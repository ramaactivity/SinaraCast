// Turns a raw platform error (Instagram/Threads/TikTok Graph API, usually English) into
// a plain Indonesian sentence with a next step. Our own Indonesian reasons pass through
// unchanged. Used for notifications (server) and Riwayat (browser); the raw text stays
// in post_attempt for debugging.
const ENGLISH = /\b(the|is|not|an|failed|error|invalid|unable|cannot|could|unknown|please|requested|only|has|been|failure|wrong|was|this|that|occurred|with|for|of|to)\b/i;

export function humanReason(msg) {
  const m = String(msg || "").trim();
  if (!m || !ENGLISH.test(m)) return m;
  if (/access token|session has expired|oauth|error validating|token.*(expired|invalid)/i.test(m)) return "Koneksi ke akun terputus. Sambungkan ulang akunnya di Manajemen Akun.";
  if (/permission|not authorized|does not have/i.test(m)) return "Izin akun kurang. Sambungkan ulang akunnya dan setujui semua izin yang diminta.";
  if (/rate limit|too many|limit (reached|exceeded)|application request limit/i.test(m)) return "Batas posting dari platform tercapai. Coba lagi beberapa jam lagi.";
  if (/aspect ratio/i.test(m)) return "Ukuran gambar tidak diterima. Pakai gambar tegak 9:16 untuk Story, 4:5 untuk Feed.";
  if (/video|duration|codec|frame rate/i.test(m)) return "Video tidak diterima platform. Cek durasi dan formatnya (MP4).";
  if (/media id is not available|unknown error|only photo or video|timeout|requested resource|try again|temporarily|unexpected/i.test(m)) return "Ada gangguan sesaat di sisi platform. Biasanya cukup dicoba lagi.";
  return "Postingan ditolak platform. Coba lagi, atau cek detailnya di Riwayat.";
}
