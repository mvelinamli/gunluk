import Foundation
import CloudKit
import Capacitor

/// iOS CloudKit Private Database köprüsü.
/// Yalnızca istemci tarafında AES-256-GCM ile şifrelenmiş zarfları ve ses bloblarını saklar.
@objc(CloudKitSyncPlugin)
public class CloudKitSyncPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "CloudKitSyncPlugin"
    public let jsName = "CloudKitSync"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "isAccountAvailable", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "fetchHeader", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "saveHeader", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "fetchChanges", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "saveRecords", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "fetchAsset", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "saveAsset", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "deleteAsset", returnType: CAPPluginReturnPromise),
    ]

    static let defaultContainerId = "iCloud.com.gunluk.mobile"
    static let defaultZoneName = "GunlukVaultZone"
    static let headerRecordType = "VaultHeader"
    static let headerRecordName = "vault-header"
    static let envelopeRecordType = "SyncEnvelope"
    static let blobRecordType = "VoiceBlob"

    private func resolveTarget(for call: CAPPluginCall) -> (CKContainer, CKDatabase, CKRecordZone.ID) {
        let info = Bundle.main.infoDictionary
        let isTestBundle = (info?["GunlukTestMode"] as? Bool) == true
            || Bundle.main.bundleIdentifier == "com.gunluk.mobile.test"
        let fallbackContainer = (info?["GunlukCloudKitContainerId"] as? String)
            ?? (isTestBundle ? "iCloud.com.gunluk.mobile.test" : Self.defaultContainerId)
        let fallbackZone = (info?["GunlukCloudKitZoneName"] as? String)
            ?? (isTestBundle ? "GunlukVaultTestZone" : Self.defaultZoneName)

        let containerId = call.getString("containerId") ?? fallbackContainer
        let zoneName = call.getString("zoneName") ?? fallbackZone
        let container = CKContainer(identifier: containerId)
        let zoneID = CKRecordZone.ID(zoneName: zoneName, ownerName: CKCurrentUserDefaultName)
        return (container, container.privateCloudDatabase, zoneID)
    }

    private func ensureZone(_ db: CKDatabase, zoneID: CKRecordZone.ID) async throws {
        let zone = CKRecordZone(zoneID: zoneID)
        _ = try await db.save(zone)
    }

    private func rejectClassified(_ call: CAPPluginCall, error: Error) {
        if let ck = error as? CKError {
            switch ck.code {
            case .networkUnavailable, .networkFailure:
                call.reject("OFFLINE: Ağ bağlantısı yok.", "OFFLINE", ck)
                return
            case .serviceUnavailable, .requestRateLimited, .zoneBusy, .serverRecordChanged, .limitExceeded:
                call.reject("TRANSIENT: CloudKit geçici olarak yanıt vermedi (\(ck.code.rawValue)).", "TRANSIENT", ck)
                return
            case .notAuthenticated, .accountTemporarilyUnavailable:
                call.reject("BLOCKED: iCloud hesabı oturumu açık değil.", "BLOCKED", ck)
                return
            case .missingEntitlement, .badContainer, .permissionFailure, .quotaExceeded:
                call.reject("BLOCKED: CloudKit container veya entitlement yapılandırması eksik (\(ck.localizedDescription)).", "BLOCKED", ck)
                return
            default:
                break
            }
        }
        call.reject("ERROR: \(error.localizedDescription)", "ERROR", error)
    }

    @objc func isAccountAvailable(_ call: CAPPluginCall) {
        let (container, _, _) = resolveTarget(for: call)
        Task {
            do {
                let status = try await container.accountStatus()
                call.resolve(["available": status == .available, "status": status.rawValue])
            } catch {
                self.rejectClassified(call, error: error)
            }
        }
    }

    @objc func fetchHeader(_ call: CAPPluginCall) {
        let (_, db, zoneID) = resolveTarget(for: call)
        Task {
            do {
                try await self.ensureZone(db, zoneID: zoneID)
                let recordID = CKRecord.ID(recordName: Self.headerRecordName, zoneID: zoneID)
                do {
                    let record = try await db.record(for: recordID)
                    guard let json = record["jsonData"] as? String else {
                        call.resolve(["header": NSNull()])
                        return
                    }
                    call.resolve(["headerJson": json])
                } catch let ck as CKError where ck.code == .unknownItem {
                    call.resolve(["headerJson": NSNull()])
                }
            } catch {
                self.rejectClassified(call, error: error)
            }
        }
    }

    @objc func saveHeader(_ call: CAPPluginCall) {
        guard let headerJson = call.getString("headerJson") else {
            call.reject("ERROR: headerJson eksik.", "ERROR")
            return
        }
        let (_, db, zoneID) = resolveTarget(for: call)
        Task {
            do {
                try await self.ensureZone(db, zoneID: zoneID)
                let recordID = CKRecord.ID(recordName: Self.headerRecordName, zoneID: zoneID)
                let record: CKRecord
                do {
                    record = try await db.record(for: recordID)
                } catch let ck as CKError where ck.code == .unknownItem {
                    record = CKRecord(recordType: Self.headerRecordType, recordID: recordID)
                }
                record["jsonData"] = headerJson as CKRecordValue
                _ = try await db.save(record)
                call.resolve(["ok": true])
            } catch {
                self.rejectClassified(call, error: error)
            }
        }
    }

    @objc func fetchChanges(_ call: CAPPluginCall) {
        let (_, db, zoneID) = resolveTarget(for: call)
        let tokenBase64 = call.getString("token")
        var previousToken: CKServerChangeToken? = nil
        if let tokenBase64 = tokenBase64, !tokenBase64.isEmpty, let data = Data(base64Encoded: tokenBase64) {
            previousToken = try? NSKeyedUnarchiver.unarchivedObject(ofClass: CKServerChangeToken.self, from: data)
        }

        Task {
            do {
                try await self.ensureZone(db, zoneID: zoneID)
                let (records, nextToken) = try await self.runZoneChanges(db: db, zoneID: zoneID, previousToken: previousToken)
                var nextTokenB64 = ""
                if let nextToken = nextToken,
                   let archived = try? NSKeyedArchiver.archivedData(withRootObject: nextToken, requiringSecureCoding: true) {
                    nextTokenB64 = archived.base64EncodedString()
                }
                call.resolve(["records": records, "token": nextTokenB64])
            } catch {
                self.rejectClassified(call, error: error)
            }
        }
    }

    private func runZoneChanges(db: CKDatabase, zoneID: CKRecordZone.ID, previousToken: CKServerChangeToken?) async throws -> ([[String: Any]], CKServerChangeToken?) {
        try await withCheckedThrowingContinuation { continuation in
            var collected: [[String: Any]] = []
            var finalToken: CKServerChangeToken? = previousToken
            let config = CKFetchRecordZoneChangesOperation.ZoneConfiguration()
            config.previousServerChangeToken = previousToken

            let op = CKFetchRecordZoneChangesOperation(
                recordZoneIDs: [zoneID],
                configurationsByRecordZoneID: [zoneID: config]
            )
            op.recordWasChangedBlock = { _, result in
                guard case .success(let record) = result,
                      record.recordType == Self.envelopeRecordType,
                      let id = record["envelopeId"] as? String,
                      let kind = record["kind"] as? String,
                      let updatedAt = record["updatedAt"] as? String,
                      let revision = record["revision"] as? Int64,
                      let deviceId = record["deviceId"] as? String,
                      let idempotencyKey = record["idempotencyKey"] as? String,
                      let payloadJson = record["payloadJson"] as? String else { return }
                collected.append([
                    "id": id,
                    "kind": kind,
                    "updatedAt": updatedAt,
                    "revision": Int(revision),
                    "deviceId": deviceId,
                    "idempotencyKey": idempotencyKey,
                    "payloadJson": payloadJson,
                ])
            }
            op.recordZoneFetchResultBlock = { _, result in
                if case .success(let tuple) = result {
                    finalToken = tuple.serverChangeToken
                }
            }
            op.fetchRecordZoneChangesResultBlock = { result in
                switch result {
                case .success:
                    continuation.resume(returning: (collected, finalToken))
                case .failure(let error):
                    continuation.resume(throwing: error)
                }
            }
            db.add(op)
        }
    }

    @objc func saveRecords(_ call: CAPPluginCall) {
        guard let rawRecords = call.getArray("records") as? [[String: Any]] else {
            call.reject("ERROR: records dizisi eksik.", "ERROR")
            return
        }
        let (_, db, zoneID) = resolveTarget(for: call)
        Task {
            do {
                try await self.ensureZone(db, zoneID: zoneID)
                var ckRecords: [CKRecord] = []
                for item in rawRecords {
                    guard let id = item["id"] as? String,
                          let kind = item["kind"] as? String,
                          let updatedAt = item["updatedAt"] as? String,
                          let revision = item["revision"] as? Int,
                          let deviceId = item["deviceId"] as? String,
                          let idempotencyKey = item["idempotencyKey"] as? String,
                          let payloadJson = item["payloadJson"] as? String else { continue }
                    let recordID = CKRecord.ID(recordName: "env_\(id)", zoneID: zoneID)
                    let record = CKRecord(recordType: Self.envelopeRecordType, recordID: recordID)
                    record["envelopeId"] = id as CKRecordValue
                    record["kind"] = kind as CKRecordValue
                    record["updatedAt"] = updatedAt as CKRecordValue
                    record["revision"] = Int64(revision) as CKRecordValue
                    record["deviceId"] = deviceId as CKRecordValue
                    record["idempotencyKey"] = idempotencyKey as CKRecordValue
                    record["payloadJson"] = payloadJson as CKRecordValue
                    ckRecords.append(record)
                }
                if !ckRecords.isEmpty {
                    let op = CKModifyRecordsOperation(recordsToSave: ckRecords, recordIDsToDelete: nil)
                    op.savePolicy = .changedKeys
                    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                        op.modifyRecordsResultBlock = { result in
                            switch result {
                            case .success: continuation.resume()
                            case .failure(let error): continuation.resume(throwing: error)
                            }
                        }
                        db.add(op)
                    }
                }
                call.resolve(["ok": true])
            } catch {
                self.rejectClassified(call, error: error)
            }
        }
    }

    @objc func fetchAsset(_ call: CAPPluginCall) {
        guard let id = call.getString("id") else {
            call.reject("ERROR: id eksik.", "ERROR")
            return
        }
        let (_, db, zoneID) = resolveTarget(for: call)
        Task {
            do {
                try await self.ensureZone(db, zoneID: zoneID)
                let recordID = CKRecord.ID(recordName: "blob_\(id)", zoneID: zoneID)
                do {
                    let record = try await db.record(for: recordID)
                    guard let asset = record["payloadAsset"] as? CKAsset, let url = asset.fileURL else {
                        call.resolve(["payloadJson": NSNull()])
                        return
                    }
                    let json = try String(contentsOf: url, encoding: .utf8)
                    call.resolve(["payloadJson": json])
                } catch let ck as CKError where ck.code == .unknownItem {
                    call.resolve(["payloadJson": NSNull()])
                }
            } catch {
                self.rejectClassified(call, error: error)
            }
        }
    }

    @objc func saveAsset(_ call: CAPPluginCall) {
        guard let id = call.getString("id"), let payloadJson = call.getString("payloadJson") else {
            call.reject("ERROR: id veya payloadJson eksik.", "ERROR")
            return
        }
        let (_, db, zoneID) = resolveTarget(for: call)
        Task {
            let tempURL = FileManager.default.temporaryDirectory
                .appendingPathComponent("gunluk-blob-\(UUID().uuidString).enc")
            defer { try? FileManager.default.removeItem(at: tempURL) }
            do {
                try await self.ensureZone(db, zoneID: zoneID)
                try payloadJson.write(to: tempURL, atomically: true, encoding: .utf8)
                let recordID = CKRecord.ID(recordName: "blob_\(id)", zoneID: zoneID)
                let record = CKRecord(recordType: Self.blobRecordType, recordID: recordID)
                record["blobId"] = id as CKRecordValue
                record["payloadAsset"] = CKAsset(fileURL: tempURL)
                let op = CKModifyRecordsOperation(recordsToSave: [record], recordIDsToDelete: nil)
                op.savePolicy = .changedKeys
                try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                    op.modifyRecordsResultBlock = { result in
                        switch result {
                        case .success: continuation.resume()
                        case .failure(let error): continuation.resume(throwing: error)
                        }
                    }
                    db.add(op)
                }
                call.resolve(["ok": true])
            } catch {
                self.rejectClassified(call, error: error)
            }
        }
    }

    @objc func deleteAsset(_ call: CAPPluginCall) {
        guard let id = call.getString("id") else {
            call.reject("ERROR: id eksik.", "ERROR")
            return
        }
        let (_, db, zoneID) = resolveTarget(for: call)
        Task {
            do {
                let recordID = CKRecord.ID(recordName: "blob_\(id)", zoneID: zoneID)
                do {
                    _ = try await db.deleteRecord(withID: recordID)
                } catch let ck as CKError where ck.code == .unknownItem {
                    // Zaten silinmiş
                }
                call.resolve(["ok": true])
            } catch {
                self.rejectClassified(call, error: error)
            }
        }
    }
}
