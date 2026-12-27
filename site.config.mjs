// Sitenin genel ayarları. Dergi adını değiştirmek için sadece "name" satırını değiştirmen yeterli.
export default {
  name: 'Automatic Paper',

  // Dergi dilleri. İlk dil ana adreste (/), diğerleri /tr/ gibi alt adreste yayınlanır.
  languages: ['en', 'tr'],

  // Bölümler: id adreste görünür (/sections/health/), başlıklar her dilde ayrı.
  sections: [
    { id: 'environment', en: 'Environment & Climate', tr: 'Çevre ve İklim',
      blurb: { en: 'The earth we share, the climate we are changing, and the trust we hold it in.', tr: 'Paylaştığımız yeryüzü, değiştirdiğimiz iklim ve ona karşı emanetimiz.' } },
    { id: 'technology', en: 'Science & Technology', tr: 'Bilim ve Teknoloji',
      blurb: { en: 'Discovery, invention and what our tools are doing to us, and for us.', tr: 'Keşifler, icatlar ve araçlarımızın bize ve bizim için yaptıkları.' } },
    { id: 'society', en: 'Society', tr: 'Toplum',
      blurb: { en: 'Family, community and the ties that hold us together.', tr: 'Aile, topluluk ve bizi bir arada tutan bağlar.' } },
    { id: 'economy', en: 'Economy', tr: 'Ekonomi',
      blurb: { en: 'Wealth, work, poverty and fairness.', tr: 'Servet, emek, yoksulluk ve hakkaniyet.' } },
    { id: 'health', en: 'Nutrition & Health', tr: 'Beslenme ve Sağlık',
      blurb: { en: 'What we eat, how we heal, and the body held in trust.', tr: 'Ne yediğimiz, nasıl iyileştiğimiz ve emanet olarak bedenimiz.' } },
  ],

  // Sitede satış. "endpoint" ödeme sistemine bağlanan adrestir; boşken satın alma sayfası görünür
  // ama ödeme düğmesi "Yakında satışta" olarak kalır ve sitedeki satın al düğmeleri açılmaz.
  checkout: {
    // Satış kapalı (27 Aralık 2026). Açmak için: bu satırı alttaki adresle değiştir ve Supabase'de app_flags.sales_paused değerini 'false' yap.
    // 'https://sobcjcemzthuayhqajek.supabase.co/functions/v1/checkout'
    endpoint: '',
  },

  // Sipariş sayfası (/order/): okurun dosyasını denetleyen, yenisini gönderen ve para iadesini yapan adres.
  orderEndpoint: 'https://sobcjcemzthuayhqajek.supabase.co/functions/v1/order',

  // Bülten kayıt formu (ör. Buttondown, Mailchimp form adresi). Boşsa form "Yakında" görünür.
  newsletterAction: '',

  // İletişim e-postası (boşsa gösterilmez)
  contactEmail: 'editor@automaticpaper.com',

  social: [
    // { name: 'X', url: 'https://x.com/...' },
  ],
};
