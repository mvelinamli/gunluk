# Günlük

**Günlük**, düşüncelerinizi çevrimdışı, şifreli ve dikkat dağıtıcı unsurlardan uzak bir ortamda kaydedebilmeniz için geliştirilmiş açık kaynaklı, çapraz platform (macOS, Windows, Linux) bir masaüstü günlük uygulamasıdır.

## Özellikler

- **Çapraz Platform:** macOS, Windows ve Linux üzerinde (Electron + React + TypeScript), ayrıca iOS ve Android üzerinde (Capacitor) çalışır.
- **Yerel ve Şifreli Depolama:** Günlükler AES-256-GCM ile şifrelenmiş yerel kasada saklanır. Eşitleme isteğe bağlıdır; kapalıyken ağ bağlantısı gerekmez.
- **Metin ve şifreli sesli not:** Metin alanları düz metindir. Mikrofonla alınan sesler şifreli olarak saklanır, desteklenen cihazlarda Türkçe metne çevrilir. Fotoğraf, dosya, HTML ve URL girişine izin verilmez.
- **Başlık ve Gövde:** Her günlük notu sade bir başlık ve gövde alanından oluşur.
- **Otomatik Tarih Kaydı:** Oluşturulan her notun yazıldığı tarih ve saat otomatik olarak kaydedilir.
- **Takvim Görünümü ve Geçmiş İnceleme:** Arayüz takvim merkezlidir. Not bulunan günler takvimde işaretlenir; geçmiş günlere tıklayarak notlarınızı inceleyebilir, düzenleyebilir veya arama yapabilirsiniz.
- **Parola ve Touch ID Koruması:** Açılışta parola ister. macOS cihazlarda Touch ID ile kilit açmayı destekler; ekran kilitlendiğinde veya belirlenen hareketsizlik süresinin sonunda kasayı otomatik kilitler.
- **Yerel Dışa Aktarma:** Metin dışa aktarımı ve şifreli kasa paketi (ses dosyaları dahil) desteklenir.
- **İsteğe bağlı otomatik eşitleme:** Varsayılan olarak **kapalıdır**. Kullanıcı Ayarlar'dan bir sağlayıcıyı (Apple cihazları için CloudKit özel veritabanı veya platformlar arası WebDAV) etkinleştirdiğinde, kayıtlar sunucuya gönderilmeden önce cihazda şifrelenir ve kasa açık + ön plandayken otomatik eşitlenir:
  - **Tetikleyiciler:** Kilit açıldığında, not kaydetme/düzenleme/silme/ses ekleme sonrası (1,5 sn debounce), uygulama ön plana/odağa geldiğinde, çevrimdışı durumdan çevrimiçiye geçildiğinde ve ön planda 45 saniyelik aralıklarla.
  - **Kilitli / arka plan / çevrimdışı sınırı:** Kasa kilitlendiğinde, uygulama arka plana alındığında veya sağlayıcı kapatıldığında tüm zamanlayıcılar durur ve arka planda hiçbir düz metin/anahtar işlemi yapılmaz. Manuel ve otomatik eşitleme tek in-flight kilidini paylaşır; ağ hatalarında üstel geri çekilme (backoff) uygulanır ve açık düzenleme taslakları üzerine yazılmaz.

## Geliştirme ve Çalıştırma

Gereksinimler: Node.js 20+ ve npm.

```bash
# Bağımlılıkları yükleyin
npm install

# Geliştirme modunda çalıştırın
npm run dev

# Testleri çalıştırın
npm test

# Tip kontrolü
npm run typecheck
```

## Paketleme (macOS / Windows / Linux)

```bash
# Üretim derlemesi ve kurulum paketi oluşturma
npm run package
```

Derlenen paketler `release/` klasörüne çıkarılır (`dmg`/`zip` macOS, `nsis`/`portable` Windows, `AppImage`/`deb` Linux).

### macOS Kurulum Notu

macOS CloudKit desteği için `npm run macos:helpers` ile Swift yardımcıları derlenir. iCloud container ve uygulama kimliklerini kendi Apple Developer hesabınızda yapılandırın; macOS ve iOS uygulamalarının aynı özel container'a erişebilmesi gerekir. Uygun Apple Development/dağıtım imzası, provisioning profilleri ve Hardened Runtime gereklidir. Bu depo geliştiriciye ait sertifika veya profil içermez. Üretim ve test kimlikleri ayrı tutulmalıdır. Kamuya dağıtım için uygun imzalama ve notarization işlemlerini tamamlayın.

macOS Türkçe cihaz üstü konuşma tanıma mevcut değilse yerel `whisper-cpp` ve kullanıcının kurduğu çok dilli Whisper modeli kullanılabilir. Bulut konuşma tanıma varsayılan olarak kapalıdır.

## Mobil Uygulama (iOS / Android)

Mobil sürüm, masaüstüyle aynı React arayüzünü [Capacitor](https://capacitorjs.com) üzerinde çalıştırır. Electron ana sürecinin yerini `src/mobile/` altındaki cihaz üstü katman alır; kasa formatı (scrypt + AES-256-GCM) masaüstüyle birebir aynıdır.

- **Yerel ve şifreli:** Kasa, uygulamanın özel depolama alanında tutulur; isteğe bağlı şifreli eşitleme kapalıyken ağ bağlantısı kullanılmaz.
- **Face ID / Touch ID / parmak izi:** Kasa anahtarı Keychain (iOS) veya Keystore (Android) içinde, yalnızca biyometrik doğrulamayla okunacak şekilde saklanır.
- **Otomatik kilit:** Uygulama arka plana alındığında ve hareketsizlik süresi dolduğunda kasa kilitlenir; uygulama değiştirici önizlemesinde içerik gösterilmez.
- **Cihazlar arası aktarım:** *Ayarlar → Cihazlar Arası Aktarım* ile kasa şifreli tek bir dosya olarak dışa aktarılır (AirDrop, Dosyalar, USB vb. ile taşınır) ve diğer cihazda o kasanın parolasıyla içe alınır. Kayıpsız birleştirme aynı içeriği tekilleştirir ve farklı içerik çakışmalarında iki kopyayı korur. Aynı özellik masaüstü uygulamasında da vardır.

iCloud ile başka bir kasaya geçmeden önce her iki kasanın şifreli yedeğini alın. Başka bir kasaya bağlanırken hedef Günlük kasasının parolası gerekir. Mevcut bir kasanın yeniden anahtarlanmasında doğrulanmış geri dönüş yedeği alınır.

Gereksinimler: iOS için Xcode; Android için Android SDK ve uyumlu JDK. Android’de WebDAV ve cihaz üstü ses tanıma yolu bulunur; bu değişiklik seti fiziksel Android cihazda uçtan uca doğrulanmamıştır.

```bash
# Web derlemesini üretip yerel projelere kopyalayın
npm run mobile:sync

# iOS: Xcode projesini açın (imzalama için kendi ekibinizi seçin)
npm run mobile:ios

# Android: bağlı cihazda/emülatörde çalıştırın veya hata ayıklama APK'sı üretin
npm run mobile:android
npm run mobile:apk   # android/app/build/outputs/apk/debug/app-debug.apk
```

Arayüzü telefon düzeninde hızlıca denemek için `npx vite` çalıştırıp tarayıcıyı dar bir pencerede açabilirsiniz; bu modda kasa tarayıcının yerel depolamasında tutulur.

## Lisans

[MIT](LICENSE)
