# Dergi sitesi

Her insanı ilgilendiren meseleler üzerine yazan, İngilizce ve Türkçe yayın yapan dijital derginin sitesi. Derginin adı **Automatic Paper**; adı değiştirmek için `site.config.mjs` dosyasındaki `name` satırını değiştirmen yeterli.

## Sitede neler var

- **Ana sayfa:** üstte son 4 sayının kapağı, altında küçük kapaklarla eski sayılar şeridi, kapak yazısı, bölümler, video paneli ve bülten.
- **Sayı sayfası:** bir kapağa tıklayınca o sayının editör notu ve içindeki yazılar açılır.
- **Yazı sayfası:** başlık, ana görsel; görselin altında sesli okuma oynatıcısı (hız ayarlı), yazıyı büyütme/küçültme (A− / A+) ve paylaş düğmesi; metnin içinde resim ya da video paneli; en altta kaynaklar ve "Bu sayıdan diğer yazılar".
- **Bölümler, video arşivi, hakkında, arama.**
- **EN | TR** dil düğmesi: İngilizce ana adreste (`/`), Türkçe `/tr/` altında. Bir yazının çevirisi varsa düğme doğrudan çeviriye geçer.
- Görsellerde insan yok. Görsel yüklenmeyen yazılar ve sayılar için otomatik manzara, mimari ve kitaplık görselleri üretilir.

## Siteyi ilk kez yayına almak (bir kerelik)

1. GitHub'da bu depoda **Settings → Pages** bölümüne gir.
2. **Build and deployment → Source** kısmında **GitHub Actions**'ı seç.
3. Site birkaç dakika içinde `https://KULLANICI.github.io/DEPO/` adresinde açılır. Bundan sonra yapılan her değişiklik kendiliğinden yayınlanır.

## Yazı, sayı ve video eklemek

**Yönetim paneliyle (önerilen):**

1. Sitenin adresinin sonuna `/admin/` ekleyip aç.
2. "Sign In with Token" (anahtarla giriş) seç. Anahtarı GitHub'da **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token** yolundan oluştur: yalnızca bu depoyu seç, **Contents** iznini **Read and write** yap. Anahtarı kimseyle paylaşma.
3. **Yazılar**, **Sayılar** ya da **Videolar** bölümünden yeni kayıt ekle ve kaydet. Birkaç dakika içinde sitede görünür.

**Doğrudan dosyayla:** `content/articles`, `content/issues` ve `content/videos` klasörlerindeki örnek dosyaları kopyalayıp düzenleyebilirsin.

### Yazı ayrıntıları

- **Sayı numarası:** yazının hangi sayıda görüneceğini belirler. Bir sayıda "kapak yazısı" işaretli yazı ana sayfada manşet olur.
- **Çeviri eşleştirme anahtarı:** bir yazının Türkçe ve İngilizce hâllerine aynı kelimeyi yaz (ör. `su`).
- **Kaynaklar:** metinde ilgili cümlenin sonuna `[^1]` yaz; kaynak listesindeki ilk satıra bağlanır. `[^2]` ikinci kaynağa bağlanır.
- **Alıntı:** satırın başına `>` koyarsan büyük alıntı olarak görünür.
- **Sesli okuma:** MP3 yüklersen o çalınır. Yüklemezsen yazı okurun tarayıcısının sesiyle okunur.
- **Video:** YouTube bağlantısını yapıştırman yeterli; video yazının içindeki panelde açılır. Video yoksa "Ek görsel" panelde gösterilir.
- **Görseller:** insan içermeyen görseller yükle.

## Satış: sayı satın alma ve EPUB

- Abonelik ve üyelik yok; her sayı ayrı satılır. Her sayıda **bir yazı herkese açıktır** ("Ücretsiz okunsun" işaretli yazı; yoksa kapak yazısı). Diğer yazıların sitede yalnızca ilk iki paragrafı durur; yazının tamamı sitenin hiçbir dosyasına konmaz.
- Sayının **Satın alma bağlantısı** alanına satış platformundaki ürün sayfasının adresi yazılır. Boşsa düğmeler "Yakında satışta" görünür.
- **Sitede satış:** her sayının `/buy/01/` gibi bir satın alma sayfası vardır. Sayfada satış usulü metni durur; alıcı e-postasını iki kez yazar, iki adres aynıysa ödemeye geçer. Ödeme sistemi bağlanınca adresi `site.config.mjs` içindeki `checkout.endpoint` satırına yazılır; o zamana kadar düğme "Yakında satışta" görünür.
- Sayının EPUB3 dosyası `npm run epub -- 1` ile üretilir (Sayı 01, her dil için ayrı dosya, `epub/` klasörüne). Bu dosya satış platformuna yüklenir; platform satın alanın e-postasına gönderir. `epub/` klasörü siteye ve depoya girmez.

## Ayarlar (`site.config.mjs`)

- `name`: dergi adı
- `sections`: bölümler ve açıklamaları
- `newsletterAction`: bülten kayıt formunun adresi (boşsa form "Yakında" görünür)
- `contactEmail`, `social`: iletişim ve sosyal medya

Arayüz metinleri (menü, düğmeler, "Neden varız" yazısı, sık sorulanlar) `lib/i18n.mjs` dosyasında, her iki dilde.

## Örnek içerik

`content/` klasöründeki 8 sayı, 6 yazı (her biri iki dilde) ve 5 video örnektir; yerlerine kendi içeriğin gelecek. Yazar adı olarak "Editörler" kullanıldı. Kaynak olarak yalnızca herkese açık BM ve UNESCO belgeleri gösterildi.

## Bilgisayarda derlemek

```
npm install
npm run build
npm run preview
```

## İade ve yenisi

- İade koşulları sayfasının (`/refunds/`) altında **İade ve yenisi** bölümü vardır (`#help`). Okur satın alırken kullandığı e-posta adresini yazar; kod, okura özel bağlantı ya da dosya istenmez. Satın alma e-postasında bu bölümün bağlantısı durur.
- Karar okurun dosyasına değil kayıtlara göre verilir. Sayı teslim edilemediyse ya da sayının asıl dosyasında kusur bulunduysa iki düğme açılır: **Yenisini gönder** ve **Para iadesi**; seçim okurundur. Gönderilen dosya sağlamsa yalnızca **Yenisini gönder** açılır.
- Sayı hep satın alınan adrese gider. Her satın almada bir kez iade yapılır; iade ödeme aracısına (Creem ya da Shopier) kendiliğinden bildirilir, para ödeyen karta döner.
- Bir sayının dosyasında kusur bulunursa Supabase'de `issues` tablosunda o sayının `refund_open` alanı açılır; o sayıyı alan herkese iade düğmesi görünür.
- Sunucu kodu `supabase/functions/` klasöründedir (`checkout`, `creem-webhook`, `order`, `deliver`).

## Creem bağlantısı

- `checkout`: satın alma formu buraya gelir; satın almayı "bekliyor" olarak kaydeder, Creem'de alıcıya özel ödeme oturumu açar. Sayının Creem ürünü `issues.creem_product_id` alanındadır (boşsa adı ve fiyatı tutan ürün bulunup yazılır).
- `creem-webhook`: Creem'in ödeme bildirimi. İmzayı doğrular, oturumu Creem'den okur, "ödendi" yapar, sayıyı e-postayla gönderir; e-posta gidemezse parayı iade eder. Creem panelinden yapılan iadeyi de kayda işler.
- Supabase gizli anahtarları: `CREEM_API_KEY` ve `CREEM_WEBHOOK_SECRET`. Creem panelinde bildirim adresi: `https://sobcjcemzthuayhqajek.supabase.co/functions/v1/creem-webhook`.
