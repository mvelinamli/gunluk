import Foundation
import CloudKit

/// macOS Electron için güvenli CloudKit Private Database yerel yardımcısı.
/// stdin üzerinden tek bir JSON isteği alır, stdout'a JSON yanıtı yazar.
/// iOS CloudKitSyncPlugin ile aynı container (iCloud.com.gunluk.mobile), bölge (GunlukVaultZone)
/// ve şifreli kayıt/asset şemasını kullanır.

let defaultContainerId = "iCloud.com.gunluk.mobile"
let defaultZoneName = "GunlukVaultZone"
let headerRecordType = "VaultHeader"
let headerRecordName = "vault-header"
let envelopeRecordType = "SyncEnvelope"
let blobRecordType = "VoiceBlob"

func emit(_ obj: [String: Any]) -> Never {
    if let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
       let text = String(data: data, encoding: .utf8) {
        FileHandle.standardOutput.write(Data((text + "\n").utf8))
    }
    exit(0)
}

func emitError(_ error: Error) -> Never {
    if let ck = error as? CKError {
        switch ck.code {
        case .networkUnavailable, .networkFailure:
            emit(["ok": false, "errorCode": "OFFLINE", "error": "Ağ bağlantısı yok."])
        case .serviceUnavailable, .requestRateLimited, .zoneBusy, .serverRecordChanged, .limitExceeded:
            emit(["ok": false, "errorCode": "TRANSIENT", "error": "CloudKit geçici hatası (\(ck.code.rawValue))."])
        case .notAuthenticated, .accountTemporarilyUnavailable:
            emit(["ok": false, "errorCode": "BLOCKED", "error": "iCloud hesabı oturumu açık değil."])
        case .missingEntitlement, .badContainer, .permissionFailure, .quotaExceeded:
            emit(["ok": false, "errorCode": "BLOCKED", "error": "CloudKit entitlement/container yapılandırması eksik: \(ck.localizedDescription)"])
        default:
            break
        }
    }
    emit(["ok": false, "errorCode": "ERROR", "error": error.localizedDescription])
}

func ensureZone(_ db: CKDatabase) async throws {
    _ = try await db.save(CKRecordZone(zoneID: zoneID))
}

func runZoneChanges(db: CKDatabase, previousToken: CKServerChangeToken?) async throws -> ([[String: Any]], CKServerChangeToken?) {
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
                  record.recordType == envelopeRecordType,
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
            case .success: continuation.resume(returning: (collected, finalToken))
            case .failure(let err): continuation.resume(throwing: err)
            }
        }
        db.add(op)
    }
}

let inputData = FileHandle.standardInput.readDataToEndOfFile()
guard let req = (try? JSONSerialization.jsonObject(with: inputData)) as? [String: Any],
      let opName = req["op"] as? String else {
    emit(["ok": false, "errorCode": "ERROR", "error": "Geçersiz JSON komutu."])
}

let containerId = (req["containerId"] as? String) ?? defaultContainerId
let zoneName = (req["zoneName"] as? String) ?? defaultZoneName
let zoneID = CKRecordZone.ID(zoneName: zoneName, ownerName: CKCurrentUserDefaultName)
let container = CKContainer(identifier: containerId)
let db = container.privateCloudDatabase

Task {
    do {
        switch opName {
        case "isAccountAvailable":
            let status = try await container.accountStatus()
            emit(["ok": true, "available": status == .available, "status": status.rawValue])

        case "fetchHeader":
            try await ensureZone(db)
            let recordID = CKRecord.ID(recordName: headerRecordName, zoneID: zoneID)
            do {
                let record = try await db.record(for: recordID)
                emit(["ok": true, "headerJson": (record["jsonData"] as? String) ?? NSNull()])
            } catch let ck as CKError where ck.code == .unknownItem {
                emit(["ok": true, "headerJson": NSNull()])
            }

        case "saveHeader":
            guard let headerJson = req["headerJson"] as? String else {
                emit(["ok": false, "errorCode": "ERROR", "error": "headerJson eksik."])
            }
            try await ensureZone(db)
            let recordID = CKRecord.ID(recordName: headerRecordName, zoneID: zoneID)
            let record: CKRecord
            do {
                record = try await db.record(for: recordID)
            } catch let ck as CKError where ck.code == .unknownItem {
                record = CKRecord(recordType: headerRecordType, recordID: recordID)
            }
            record["jsonData"] = headerJson as CKRecordValue
            _ = try await db.save(record)
            emit(["ok": true])

        case "fetchChanges":
            try await ensureZone(db)
            var prevToken: CKServerChangeToken? = nil
            if let tokenB64 = req["token"] as? String, !tokenB64.isEmpty,
               let data = Data(base64Encoded: tokenB64) {
                prevToken = try? NSKeyedUnarchiver.unarchivedObject(ofClass: CKServerChangeToken.self, from: data)
            }
            let (records, nextToken) = try await runZoneChanges(db: db, previousToken: prevToken)
            var nextTokenB64 = ""
            if let nextToken = nextToken,
               let archived = try? NSKeyedArchiver.archivedData(withRootObject: nextToken, requiringSecureCoding: true) {
                nextTokenB64 = archived.base64EncodedString()
            }
            emit(["ok": true, "records": records, "token": nextTokenB64])

        case "saveRecords":
            guard let rawRecords = req["records"] as? [[String: Any]] else {
                emit(["ok": false, "errorCode": "ERROR", "error": "records eksik."])
            }
            try await ensureZone(db)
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
                let record = CKRecord(recordType: envelopeRecordType, recordID: recordID)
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
                        case .failure(let err): continuation.resume(throwing: err)
                        }
                    }
                    db.add(op)
                }
            }
            emit(["ok": true])

        case "fetchAsset":
            guard let id = req["id"] as? String else {
                emit(["ok": false, "errorCode": "ERROR", "error": "id eksik."])
            }
            try await ensureZone(db)
            let recordID = CKRecord.ID(recordName: "blob_\(id)", zoneID: zoneID)
            do {
                let record = try await db.record(for: recordID)
                guard let asset = record["payloadAsset"] as? CKAsset, let url = asset.fileURL else {
                    emit(["ok": true, "payloadJson": NSNull()])
                }
                let json = try String(contentsOf: url, encoding: .utf8)
                emit(["ok": true, "payloadJson": json])
            } catch let ck as CKError where ck.code == .unknownItem {
                emit(["ok": true, "payloadJson": NSNull()])
            }

        case "saveAsset":
            guard let id = req["id"] as? String, let payloadJson = req["payloadJson"] as? String else {
                emit(["ok": false, "errorCode": "ERROR", "error": "id veya payloadJson eksik."])
            }
            let tempURL = FileManager.default.temporaryDirectory
                .appendingPathComponent("gunluk-blob-\(UUID().uuidString).enc")
            defer { try? FileManager.default.removeItem(at: tempURL) }
            try await ensureZone(db)
            try payloadJson.write(to: tempURL, atomically: true, encoding: .utf8)
            let recordID = CKRecord.ID(recordName: "blob_\(id)", zoneID: zoneID)
            let record = CKRecord(recordType: blobRecordType, recordID: recordID)
            record["blobId"] = id as CKRecordValue
            record["payloadAsset"] = CKAsset(fileURL: tempURL)
            let op = CKModifyRecordsOperation(recordsToSave: [record], recordIDsToDelete: nil)
            op.savePolicy = .changedKeys
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                op.modifyRecordsResultBlock = { result in
                    switch result {
                    case .success: continuation.resume()
                    case .failure(let err): continuation.resume(throwing: err)
                    }
                }
                db.add(op)
            }
            emit(["ok": true])

        case "deleteAsset":
            guard let id = req["id"] as? String else {
                emit(["ok": false, "errorCode": "ERROR", "error": "id eksik."])
            }
            let recordID = CKRecord.ID(recordName: "blob_\(id)", zoneID: zoneID)
            do {
                _ = try await db.deleteRecord(withID: recordID)
            } catch let ck as CKError where ck.code == .unknownItem {
                // Zaten silinmiş
            }
            emit(["ok": true])

        default:
            emit(["ok": false, "errorCode": "ERROR", "error": "Bilinmeyen işlem: \(opName)"])
        }
    } catch {
        emitError(error)
    }
}

dispatchMain()
