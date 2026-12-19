// Kamus wilayah Indonesia untuk dasbor Super Admin (#120): kota profil (teks bebas) → kode provinsi BPS.
// Tanpa migrasi & tanpa data baru dari pengguna — hanya normalisasi nilai `users.city` yang sudah ada.
// Kode: Kemendagri/BPS 2 digit (38 provinsi pasca pemekaran Papua 2022). Kota yang tidak dikenali → null (dihitung "unknown").

export interface Province {
  code: string;
  name: string;
}

export const PROVINCES: readonly Province[] = [
  { code: '11', name: 'Aceh' },
  { code: '12', name: 'Sumatera Utara' },
  { code: '13', name: 'Sumatera Barat' },
  { code: '14', name: 'Riau' },
  { code: '15', name: 'Jambi' },
  { code: '16', name: 'Sumatera Selatan' },
  { code: '17', name: 'Bengkulu' },
  { code: '18', name: 'Lampung' },
  { code: '19', name: 'Kepulauan Bangka Belitung' },
  { code: '21', name: 'Kepulauan Riau' },
  { code: '31', name: 'DKI Jakarta' },
  { code: '32', name: 'Jawa Barat' },
  { code: '33', name: 'Jawa Tengah' },
  { code: '34', name: 'DI Yogyakarta' },
  { code: '35', name: 'Jawa Timur' },
  { code: '36', name: 'Banten' },
  { code: '51', name: 'Bali' },
  { code: '52', name: 'Nusa Tenggara Barat' },
  { code: '53', name: 'Nusa Tenggara Timur' },
  { code: '61', name: 'Kalimantan Barat' },
  { code: '62', name: 'Kalimantan Tengah' },
  { code: '63', name: 'Kalimantan Selatan' },
  { code: '64', name: 'Kalimantan Timur' },
  { code: '65', name: 'Kalimantan Utara' },
  { code: '71', name: 'Sulawesi Utara' },
  { code: '72', name: 'Sulawesi Tengah' },
  { code: '73', name: 'Sulawesi Selatan' },
  { code: '74', name: 'Sulawesi Tenggara' },
  { code: '75', name: 'Gorontalo' },
  { code: '76', name: 'Sulawesi Barat' },
  { code: '81', name: 'Maluku' },
  { code: '82', name: 'Maluku Utara' },
  { code: '91', name: 'Papua' },
  { code: '92', name: 'Papua Barat' },
  { code: '93', name: 'Papua Selatan' },
  { code: '94', name: 'Papua Tengah' },
  { code: '95', name: 'Papua Pegunungan' },
  { code: '96', name: 'Papua Barat Daya' },
];

const BY_CODE = new Map(PROVINCES.map((p) => [p.code, p]));
export const provinceName = (code: string): string | null => BY_CODE.get(code)?.name ?? null;

/** Kunci pencarian: huruf kecil, tanpa diakritik/tanda baca, spasi tunggal, tanpa awalan administratif. */
export function normalizePlace(raw: string): string {
  let s = raw
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  s = s.replace(/^(kota administrasi|kota adm|kabupaten|kab|kota|kodya|provinsi|prov)\s+/, '');
  return s;
}

// code → daftar nama (kota/kabupaten besar & alias umum). Kunci sudah dalam bentuk normalizePlace().
const CITY_TABLE: Record<string, string[]> = {
  '11': ['aceh', 'nanggroe aceh darussalam', 'nad', 'banda aceh', 'lhokseumawe', 'langsa', 'sabang', 'subulussalam', 'aceh besar', 'aceh utara', 'bireuen', 'meulaboh'],
  '12': ['sumatera utara', 'sumut', 'medan', 'binjai', 'pematangsiantar', 'pematang siantar', 'tebing tinggi', 'tanjungbalai', 'tanjung balai', 'sibolga', 'padangsidimpuan', 'padang sidempuan', 'gunungsitoli', 'deli serdang', 'langkat', 'karo', 'toba', 'samosir', 'simalungun', 'labuhanbatu', 'asahan', 'kisaran'],
  '13': ['sumatera barat', 'sumbar', 'padang', 'bukittinggi', 'payakumbuh', 'solok', 'sawahlunto', 'padang panjang', 'pariaman', 'agam', 'tanah datar', 'pesisir selatan'],
  '14': ['riau', 'pekanbaru', 'dumai', 'siak', 'kampar', 'rokan hulu', 'rokan hilir', 'indragiri hulu', 'indragiri hilir', 'bengkalis', 'pelalawan'],
  '15': ['jambi', 'sungai penuh', 'muaro jambi', 'batanghari', 'merangin', 'kerinci', 'tebo', 'bungo'],
  '16': ['sumatera selatan', 'sumsel', 'palembang', 'lubuklinggau', 'lubuk linggau', 'prabumulih', 'pagar alam', 'ogan komering ilir', 'ogan komering ulu', 'muara enim', 'banyuasin', 'musi banyuasin', 'musi rawas'],
  '17': ['bengkulu', 'rejang lebong', 'curup', 'bengkulu utara', 'bengkulu selatan', 'seluma'],
  '18': ['lampung', 'bandar lampung', 'bandarlampung', 'metro', 'lampung selatan', 'lampung tengah', 'lampung utara', 'lampung timur', 'lampung barat', 'pringsewu', 'pesawaran', 'tulang bawang', 'way kanan'],
  '19': ['bangka belitung', 'kepulauan bangka belitung', 'babel', 'pangkalpinang', 'pangkal pinang', 'bangka', 'belitung', 'tanjung pandan', 'sungailiat', 'muntok'],
  '21': ['kepulauan riau', 'kepri', 'batam', 'tanjungpinang', 'tanjung pinang', 'bintan', 'karimun', 'natuna', 'lingga', 'anambas'],
  '31': ['dki jakarta', 'jakarta', 'jakarta pusat', 'jakarta utara', 'jakarta barat', 'jakarta selatan', 'jakarta timur', 'kepulauan seribu', 'jaksel', 'jakpus', 'jakut', 'jakbar', 'jaktim', 'djakarta', 'dki'],
  '32': ['jawa barat', 'jabar', 'bandung', 'bandung barat', 'cimahi', 'bekasi', 'depok', 'bogor', 'sukabumi', 'cirebon', 'tasikmalaya', 'banjar', 'karawang', 'purwakarta', 'subang', 'garut', 'sumedang', 'cianjur', 'indramayu', 'kuningan', 'majalengka', 'ciamis', 'pangandaran', 'lembang', 'jatinangor', 'cibinong'],
  '33': ['jawa tengah', 'jateng', 'semarang', 'surakarta', 'solo', 'salatiga', 'magelang', 'pekalongan', 'tegal', 'purwokerto', 'banyumas', 'cilacap', 'kudus', 'jepara', 'demak', 'klaten', 'sukoharjo', 'karanganyar', 'boyolali', 'sragen', 'wonogiri', 'purbalingga', 'kebumen', 'purworejo', 'temanggung', 'wonosobo', 'batang', 'pemalang', 'brebes', 'rembang', 'pati', 'blora', 'grobogan', 'ungaran', 'kendal', 'banjarnegara'],
  '34': ['di yogyakarta', 'daerah istimewa yogyakarta', 'diy', 'yogyakarta', 'yogya', 'jogja', 'jogjakarta', 'sleman', 'bantul', 'gunungkidul', 'gunung kidul', 'kulon progo', 'wates', 'wonosari'],
  '35': ['jawa timur', 'jatim', 'surabaya', 'malang', 'batu', 'kediri', 'blitar', 'madiun', 'mojokerto', 'pasuruan', 'probolinggo', 'sidoarjo', 'gresik', 'lamongan', 'jombang', 'nganjuk', 'tuban', 'bojonegoro', 'ngawi', 'magetan', 'ponorogo', 'pacitan', 'trenggalek', 'tulungagung', 'lumajang', 'jember', 'banyuwangi', 'situbondo', 'bondowoso', 'madura', 'bangkalan', 'sampang', 'pamekasan', 'sumenep'],
  '36': ['banten', 'serang', 'cilegon', 'tangerang', 'tangerang selatan', 'tangsel', 'pandeglang', 'lebak', 'rangkasbitung', 'bsd', 'serpong'],
  '51': ['bali', 'denpasar', 'badung', 'gianyar', 'ubud', 'tabanan', 'buleleng', 'singaraja', 'klungkung', 'karangasem', 'bangli', 'jembrana', 'kuta', 'seminyak', 'canggu', 'sanur', 'nusa dua'],
  '52': ['nusa tenggara barat', 'ntb', 'mataram', 'bima', 'dompu', 'sumbawa', 'sumbawa besar', 'lombok', 'lombok barat', 'lombok tengah', 'lombok timur', 'lombok utara', 'praya', 'selong'],
  '53': ['nusa tenggara timur', 'ntt', 'kupang', 'ende', 'maumere', 'sikka', 'flores', 'labuan bajo', 'manggarai', 'manggarai barat', 'ruteng', 'sumba', 'waingapu', 'tambolaka', 'atambua', 'belu', 'alor', 'larantuka', 'bajawa', 'ngada'],
  '61': ['kalimantan barat', 'kalbar', 'pontianak', 'singkawang', 'sambas', 'sanggau', 'sintang', 'ketapang', 'kubu raya', 'mempawah', 'landak', 'sekadau'],
  '62': ['kalimantan tengah', 'kalteng', 'palangka raya', 'palangkaraya', 'sampit', 'kotawaringin', 'pangkalan bun', 'kapuas', 'barito', 'muara teweh', 'buntok'],
  '63': ['kalimantan selatan', 'kalsel', 'banjarmasin', 'banjarbaru', 'banjar baru', 'martapura', 'barabai', 'kandangan', 'kotabaru', 'rantau', 'amuntai', 'tanah laut', 'pelaihari'],
  '64': ['kalimantan timur', 'kaltim', 'samarinda', 'balikpapan', 'bontang', 'tenggarong', 'kutai kartanegara', 'kutai', 'sangatta', 'berau', 'tanjung redeb', 'penajam', 'paser', 'ikn', 'nusantara'],
  '65': ['kalimantan utara', 'kaltara', 'tarakan', 'tanjung selor', 'bulungan', 'nunukan', 'malinau'],
  '71': ['sulawesi utara', 'sulut', 'manado', 'bitung', 'tomohon', 'kotamobagu', 'minahasa', 'minahasa utara', 'minahasa selatan', 'sangihe', 'talaud'],
  '72': ['sulawesi tengah', 'sulteng', 'palu', 'poso', 'luwuk', 'banggai', 'donggala', 'parigi', 'toli toli', 'tolitoli', 'morowali', 'buol'],
  '73': ['sulawesi selatan', 'sulsel', 'makassar', 'ujung pandang', 'parepare', 'pare pare', 'palopo', 'gowa', 'maros', 'bone', 'watampone', 'bulukumba', 'jeneponto', 'takalar', 'sinjai', 'pangkep', 'barru', 'sidrap', 'wajo', 'sengkang', 'enrekang', 'tana toraja', 'toraja', 'toraja utara', 'rantepao', 'luwu', 'selayar'],
  '74': ['sulawesi tenggara', 'sultra', 'kendari', 'baubau', 'bau bau', 'kolaka', 'konawe', 'muna', 'buton', 'wakatobi', 'bombana'],
  '75': ['gorontalo', 'boalemo', 'pohuwato', 'bone bolango', 'limboto'],
  '76': ['sulawesi barat', 'sulbar', 'mamuju', 'majene', 'polewali mandar', 'polman', 'mamasa', 'pasangkayu'],
  '81': ['maluku', 'ambon', 'tual', 'masohi', 'maluku tengah', 'seram', 'buru', 'saumlaki', 'kepulauan tanimbar', 'maluku tenggara'],
  '82': ['maluku utara', 'malut', 'ternate', 'tidore', 'tidore kepulauan', 'sofifi', 'halmahera', 'halmahera barat', 'halmahera utara', 'morotai', 'labuha', 'tobelo', 'jailolo'],
  '91': ['papua', 'jayapura', 'sentani', 'keerom', 'sarmi', 'biak', 'biak numfor', 'serui', 'yapen', 'waropen', 'supiori'],
  '92': ['papua barat', 'manokwari', 'bintuni', 'teluk bintuni', 'fakfak', 'kaimana', 'wondama', 'teluk wondama', 'pegunungan arfak', 'manokwari selatan'],
  '93': ['papua selatan', 'merauke', 'mappi', 'asmat', 'boven digoel', 'tanah merah', 'agats'],
  '94': ['papua tengah', 'nabire', 'timika', 'mimika', 'paniai', 'puncak', 'puncak jaya', 'dogiyai', 'deiyai', 'intan jaya'],
  '95': ['papua pegunungan', 'wamena', 'jayawijaya', 'yahukimo', 'tolikara', 'lanny jaya', 'nduga', 'mamberamo tengah', 'yalimo', 'pegunungan bintang'],
  '96': ['papua barat daya', 'sorong', 'sorong selatan', 'raja ampat', 'waisai', 'maybrat', 'tambrauw'],
};

const INDEX: Map<string, string> = (() => {
  const m = new Map<string, string>();
  for (const [code, names] of Object.entries(CITY_TABLE)) for (const n of names) if (!m.has(n)) m.set(n, code);
  // Nama resmi provinsi selalu dikenali (juga bila tidak tercantum di daftar kota).
  for (const p of PROVINCES) m.set(normalizePlace(p.name), p.code);
  return m;
})();

const PROVINCE_KEYS = PROVINCES.map((p) => normalizePlace(p.name)).sort((a, b) => b.length - a.length);

/**
 * Kandidat kunci pencarian dari teks bebas, berurutan: tiap bagian (dipisah koma/garis miring/titik koma/kurung), lalu
 * bagian itu tanpa akhiran nama provinsi ("bandung jawa barat" → "bandung"). Maks. 120 karakter dibaca.
 */
function candidates(raw: string): string[] {
  const out: string[] = [];
  for (const p of raw.slice(0, 120).split(/[,/;()]/).map(normalizePlace).filter(Boolean)) {
    out.push(p);
    for (const pk of PROVINCE_KEYS) if (p.length > pk.length + 1 && p.endsWith(' ' + pk)) out.push(p.slice(0, -pk.length - 1));
  }
  return out;
}

/**
 * Kode provinsi BPS untuk teks kota bebas ("Bandung", "Kota Bandung, Jawa Barat", "kab. sleman", "Jogja"), atau null
 * bila tidak dikenali ("Lainnya", kosong, nama luar negeri). Bagian setelah koma/garis miring dan akhiran provinsi dicoba
 * sehingga "Lembang, Jawa Barat" / "Bandung Jawa Barat" tetap terpetakan.
 */
export function provinceCodeForCity(raw: string | null | undefined): string | null {
  if (!raw) return null;
  for (const cand of candidates(raw)) {
    const hit = INDEX.get(CITY_ALIAS[cand] ?? cand) ?? INDEX.get(cand);
    if (hit) return hit;
  }
  return null;
}

// ---------------- Koordinat pusat KOTA (heatmap dasbor, #120) ----------------
// Kamus STATIS [lat, lng] pusat kota/kabupaten (dibulatkan 2 desimal ≈ 1 km) — BUKAN geolokasi pengguna: tidak ada GPS/IP yang
// dikumpulkan atau disimpan; titik hanya ditentukan dari teks kota profil yang sudah ada. Kota di luar kamus tidak muncul di peta.
export type LatLng = readonly [lat: number, lng: number];

/** Kotak batas Indonesia (termasuk Pulau Rote/Miangas/Sabang/Merauke) — dipakai uji sanitasi kamus. */
export const ID_BBOX = { minLat: -11.2, maxLat: 6.3, minLng: 94.9, maxLng: 141.1 } as const;

const COORDS: Record<string, LatLng> = {
  'banda aceh': [5.55, 95.32], lhokseumawe: [5.18, 97.15], langsa: [4.47, 97.97], sabang: [5.89, 95.32],
  medan: [3.59, 98.67], binjai: [3.6, 98.49], pematangsiantar: [2.96, 99.06], 'pematang siantar': [2.96, 99.06], sibolga: [1.74, 98.78], padangsidimpuan: [1.38, 99.27], kisaran: [2.98, 99.62], 'tebing tinggi': [3.33, 99.16],
  padang: [-0.95, 100.35], bukittinggi: [-0.31, 100.37], payakumbuh: [-0.22, 100.63], solok: [-0.8, 100.65], 'padang panjang': [-0.47, 100.4],
  pekanbaru: [0.51, 101.45], dumai: [1.67, 101.45], siak: [0.8, 102.05],
  jambi: [-1.61, 103.61], 'sungai penuh': [-2.06, 101.39],
  palembang: [-2.98, 104.76], lubuklinggau: [-3.3, 102.86], 'lubuk linggau': [-3.3, 102.86], prabumulih: [-3.43, 104.24], 'pagar alam': [-4.03, 103.25],
  bengkulu: [-3.8, 102.26], curup: [-3.47, 102.52],
  'bandar lampung': [-5.43, 105.26], bandarlampung: [-5.43, 105.26], metro: [-5.11, 105.31], pringsewu: [-5.36, 104.98],
  pangkalpinang: [-2.13, 106.11], 'pangkal pinang': [-2.13, 106.11], 'tanjung pandan': [-2.75, 107.65], belitung: [-2.75, 107.65],
  batam: [1.05, 104.03], tanjungpinang: [0.92, 104.45], 'tanjung pinang': [0.92, 104.45], karimun: [1.0, 103.42],
  jakarta: [-6.2, 106.82], 'jakarta pusat': [-6.18, 106.83], 'jakarta utara': [-6.14, 106.89], 'jakarta barat': [-6.17, 106.76], 'jakarta selatan': [-6.26, 106.81], 'jakarta timur': [-6.23, 106.9],
  jaksel: [-6.26, 106.81], jakpus: [-6.18, 106.83], jakut: [-6.14, 106.89], jakbar: [-6.17, 106.76], jaktim: [-6.23, 106.9], 'kepulauan seribu': [-5.61, 106.57],
  bandung: [-6.91, 107.61], 'bandung barat': [-6.84, 107.49], cimahi: [-6.87, 107.54], lembang: [-6.81, 107.62], jatinangor: [-6.93, 107.77], bekasi: [-6.24, 106.99], depok: [-6.4, 106.82], bogor: [-6.6, 106.8], cibinong: [-6.48, 106.85],
  sukabumi: [-6.92, 106.93], cirebon: [-6.71, 108.56], tasikmalaya: [-7.33, 108.22], banjar: [-7.37, 108.54], karawang: [-6.32, 107.34], purwakarta: [-6.56, 107.44], subang: [-6.57, 107.76], garut: [-7.21, 107.91], sumedang: [-6.86, 107.92], cianjur: [-6.82, 107.14], indramayu: [-6.33, 108.32], kuningan: [-6.98, 108.48],
  semarang: [-6.97, 110.42], surakarta: [-7.57, 110.82], solo: [-7.57, 110.82], salatiga: [-7.33, 110.49], magelang: [-7.47, 110.22], pekalongan: [-6.89, 109.68], tegal: [-6.87, 109.14], purwokerto: [-7.42, 109.23], banyumas: [-7.51, 109.29], cilacap: [-7.73, 109.01], kudus: [-6.8, 110.84], jepara: [-6.59, 110.67], klaten: [-7.7, 110.6], sukoharjo: [-7.68, 110.84], karanganyar: [-7.6, 111.0], boyolali: [-7.53, 110.6], sragen: [-7.43, 111.02], wonogiri: [-7.82, 110.93], kebumen: [-7.67, 109.65], purworejo: [-7.71, 110.0], temanggung: [-7.32, 110.18], wonosobo: [-7.36, 109.9], pati: [-6.75, 111.04], ungaran: [-7.14, 110.4],
  yogyakarta: [-7.8, 110.36], yogya: [-7.8, 110.36], jogja: [-7.8, 110.36], jogjakarta: [-7.8, 110.36], sleman: [-7.72, 110.35], bantul: [-7.89, 110.33], gunungkidul: [-7.96, 110.6], 'gunung kidul': [-7.96, 110.6], wonosari: [-7.96, 110.6], 'kulon progo': [-7.86, 110.16], wates: [-7.86, 110.16],
  surabaya: [-7.25, 112.75], malang: [-7.98, 112.63], batu: [-7.87, 112.53], kediri: [-7.82, 112.01], blitar: [-8.1, 112.17], madiun: [-7.63, 111.52], mojokerto: [-7.47, 112.43], pasuruan: [-7.65, 112.91], probolinggo: [-7.75, 113.22], sidoarjo: [-7.45, 112.72], gresik: [-7.16, 112.65], lamongan: [-7.12, 112.41], jombang: [-7.55, 112.23], tuban: [-6.9, 112.05], bojonegoro: [-7.15, 111.88], ponorogo: [-7.87, 111.46], tulungagung: [-8.07, 111.9], jember: [-8.17, 113.7], banyuwangi: [-8.22, 114.37], pamekasan: [-7.16, 113.48], sumenep: [-7.02, 113.87],
  serang: [-6.11, 106.15], cilegon: [-6.0, 106.05], tangerang: [-6.18, 106.63], 'tangerang selatan': [-6.29, 106.72], tangsel: [-6.29, 106.72], bsd: [-6.3, 106.67], serpong: [-6.32, 106.67], pandeglang: [-6.31, 106.1], rangkasbitung: [-6.36, 106.25],
  bali: [-8.41, 115.19], denpasar: [-8.67, 115.21], badung: [-8.55, 115.18], gianyar: [-8.54, 115.33], ubud: [-8.51, 115.26], tabanan: [-8.54, 115.12], singaraja: [-8.11, 115.09], buleleng: [-8.11, 115.09], klungkung: [-8.53, 115.4], karangasem: [-8.45, 115.61], kuta: [-8.72, 115.17], seminyak: [-8.69, 115.17], canggu: [-8.65, 115.14], sanur: [-8.69, 115.26],
  mataram: [-8.58, 116.12], bima: [-8.46, 118.73], sumbawa: [-8.5, 117.42], 'sumbawa besar': [-8.5, 117.42], lombok: [-8.65, 116.32], praya: [-8.71, 116.27],
  kupang: [-10.17, 123.61], ende: [-8.84, 121.66], maumere: [-8.62, 122.21], 'labuan bajo': [-8.5, 119.89], ruteng: [-8.61, 120.46], waingapu: [-9.66, 120.26], atambua: [-9.11, 124.89], bajawa: [-8.79, 120.98],
  pontianak: [-0.03, 109.33], singkawang: [0.91, 108.98], sanggau: [0.13, 110.6], sintang: [0.08, 111.49], ketapang: [-1.85, 109.98],
  'palangka raya': [-2.21, 113.92], palangkaraya: [-2.21, 113.92], sampit: [-2.53, 112.95], 'pangkalan bun': [-2.68, 111.62],
  banjarmasin: [-3.32, 114.59], banjarbaru: [-3.44, 114.83], 'banjar baru': [-3.44, 114.83], martapura: [-3.41, 114.85], barabai: [-2.58, 115.38], kotabaru: [-3.24, 116.22], amuntai: [-2.42, 115.25],
  samarinda: [-0.5, 117.15], balikpapan: [-1.27, 116.83], bontang: [0.13, 117.5], tenggarong: [-0.41, 116.99], sangatta: [0.5, 117.54], 'tanjung redeb': [2.15, 117.5], ikn: [-0.98, 116.7], nusantara: [-0.98, 116.7],
  tarakan: [3.3, 117.63], 'tanjung selor': [2.84, 117.37], nunukan: [4.14, 117.67],
  manado: [1.47, 124.84], bitung: [1.44, 125.19], tomohon: [1.32, 124.84], kotamobagu: [0.73, 124.31],
  palu: [-0.9, 119.87], poso: [-1.4, 120.75], luwuk: [-0.95, 122.79], 'toli toli': [1.04, 120.8], tolitoli: [1.04, 120.8],
  makassar: [-5.15, 119.41], 'ujung pandang': [-5.15, 119.41], parepare: [-4.01, 119.62], 'pare pare': [-4.01, 119.62], palopo: [-2.99, 120.2], gowa: [-5.31, 119.74], maros: [-5.0, 119.57], watampone: [-4.54, 120.33], bulukumba: [-5.55, 120.19], sengkang: [-4.13, 120.02], rantepao: [-2.97, 119.9], 'tana toraja': [-3.05, 119.74],
  kendari: [-3.97, 122.51], baubau: [-5.46, 122.63], 'bau bau': [-5.46, 122.63], kolaka: [-4.05, 121.59],
  gorontalo: [0.54, 123.06], limboto: [0.62, 122.98],
  mamuju: [-2.68, 118.89], majene: [-3.54, 118.97], 'polewali mandar': [-3.43, 119.34], polman: [-3.43, 119.34],
  ambon: [-3.7, 128.18], tual: [-5.64, 132.75], masohi: [-3.31, 128.92], saumlaki: [-7.98, 131.3],
  ternate: [0.79, 127.38], tidore: [0.68, 127.43], sofifi: [0.74, 127.57], tobelo: [1.73, 128.0], jailolo: [1.06, 127.48],
  jayapura: [-2.53, 140.72], sentani: [-2.57, 140.52], biak: [-1.18, 136.08], serui: [-1.88, 136.24],
  manokwari: [-0.86, 134.06], fakfak: [-2.93, 132.3], kaimana: [-3.65, 133.75],
  merauke: [-8.49, 140.4], 'tanah merah': [-6.1, 140.3], agats: [-5.54, 138.13],
  nabire: [-3.37, 135.49], timika: [-4.55, 136.89], mimika: [-4.55, 136.89],
  wamena: [-4.09, 138.95], jayawijaya: [-4.09, 138.95],
  sorong: [-0.88, 131.26], waisai: [-0.43, 130.83], 'raja ampat': [-0.43, 130.83],
};

/** Koordinat pusat kota untuk teks kota profil, atau null bila kota tidak ada di kamus (tidak dipetakan). */
export function cityCoords(raw: string | null | undefined): LatLng | null {
  if (!raw) return null;
  for (const c of candidates(raw)) {
    const hit = COORDS[CITY_ALIAS[c] ?? c];
    if (hit) return hit;
  }
  return null;
}

// Alias yang disatukan ke satu kota kanonik (peta/heat satu titik): seluruh wilayah DKI → "jakarta". Awalan "Kota/Kab./Kabupaten" sudah
// dibuang normalizePlace, sehingga "Kab. Sleman" → "sleman" tanpa alias.
const CITY_ALIAS: Readonly<Record<string, string>> = {
  'dki jakarta': 'jakarta', 'jakarta raya': 'jakarta', 'daerah khusus jakarta': 'jakarta', dki: 'jakarta', dkj: 'jakarta', djakarta: 'jakarta', jkt: 'jakarta',
  'jakarta pusat': 'jakarta', 'jakarta utara': 'jakarta', 'jakarta barat': 'jakarta', 'jakarta selatan': 'jakarta', 'jakarta timur': 'jakarta',
  jakpus: 'jakarta', jakut: 'jakarta', jakbar: 'jakarta', jaksel: 'jakarta', jaktim: 'jakarta',
  bdg: 'bandung', sby: 'surabaya', ngayogyakarta: 'yogyakarta', 'di yogyakarta': 'yogyakarta', 'daerah istimewa yogyakarta': 'yogyakarta', diy: 'yogyakarta',
};

// Nama kanonik: alias yang berkoordinat sama ("jogja"/"yogya"/"yogyakarta") memakai nama pertama kamus.
const CANON_BY_COORD = new Map<string, string>();
for (const [name, [lat, lng]] of Object.entries(COORDS)) if (!CANON_BY_COORD.has(`${lat},${lng}`)) CANON_BY_COORD.set(`${lat},${lng}`, name);

/**
 * Kunci KANONIK kota dari kamus (bukan teks pengguna): "Kota Bandung", "bandung, jabar", "Bandung Jawa Barat" → "bandung";
 * "Jogja" → "yogyakarta". null bila bukan kota berkoordinat dalam kamus (termasuk hanya nama provinsi atau kota kecil tanpa titik) → dihitung "unknown".
 * Hasil selalu salah satu string kamus, sehingga teks bebas tidak pernah sampai ke respons.
 */
export function canonicalCity(raw: string | null | undefined): string | null {
  if (!raw) return null;
  for (const cand of candidates(raw)) {
    const c = CITY_ALIAS[cand] ?? cand;
    const k = COORDS[c];
    if (k) return CANON_BY_COORD.get(`${k[0]},${k[1]}`) ?? c;
  }
  return null;
}

/** Label tampilan (huruf kapital awal kata) untuk kunci kanonik. */
export const cityLabel = (canon: string): string => canon.replace(/\b\p{L}/gu, (m) => m.toUpperCase());

/** Hanya untuk uji sanitasi kamus. */
export const CITY_COORDS_FOR_TEST: Readonly<Record<string, LatLng>> = COORDS;
