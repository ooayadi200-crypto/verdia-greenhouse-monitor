// Server-side message catalogue for notifications (English, French, Arabic).
export type Locale = 'en' | 'fr' | 'ar';

const metricNames: Record<string, Record<Locale, string>> = {
  air_temperature: { en: 'Air temperature', fr: "Température de l'air", ar: 'درجة حرارة الهواء' },
  humidity: { en: 'Relative humidity', fr: 'Humidité relative', ar: 'الرطوبة النسبية' },
  vpd: { en: 'Vapor pressure deficit', fr: 'Déficit de pression de vapeur', ar: 'عجز ضغط البخار' },
  soil_temperature: { en: 'Soil temperature', fr: 'Température du sol', ar: 'درجة حرارة التربة' },
  soil_moisture: { en: 'Soil moisture', fr: 'Humidité du sol', ar: 'رطوبة التربة' },
  co2: { en: 'CO₂ concentration', fr: 'Concentration de CO₂', ar: 'تركيز ثاني أكسيد الكربون' },
  light: { en: 'Light intensity', fr: 'Intensité lumineuse', ar: 'شدة الإضاءة' },
  par: { en: 'PAR', fr: 'PAR', ar: 'الإشعاع النشط ضوئياً' },
  ec: { en: 'Electrical conductivity', fr: 'Conductivité électrique', ar: 'الموصلية الكهربائية' },
  ph: { en: 'pH', fr: 'pH', ar: 'الرقم الهيدروجيني' },
  water_level: { en: 'Water tank level', fr: "Niveau du réservoir d'eau", ar: 'مستوى خزان المياه' },
  pressure: { en: 'Atmospheric pressure', fr: 'Pression atmosphérique', ar: 'الضغط الجوي' },
  battery: { en: 'Sensor battery', fr: 'Batterie du capteur', ar: 'بطارية المستشعر' },
  rssi: { en: 'Signal strength', fr: 'Force du signal', ar: 'قوة الإشارة' },
};

const titles: Record<string, Record<Locale, string>> = {
  threshold_high: { en: '{metric} too high in {greenhouse}', fr: '{metric} trop élevée dans {greenhouse}', ar: '{metric} مرتفعة جداً في {greenhouse}' },
  threshold_low: { en: '{metric} too low in {greenhouse}', fr: '{metric} trop basse dans {greenhouse}', ar: '{metric} منخفضة جداً في {greenhouse}' },
  device_offline: { en: 'Device {device} is offline', fr: 'Appareil {device} hors ligne', ar: 'الجهاز {device} غير متصل' },
  low_battery: { en: 'Low battery on {device}', fr: 'Batterie faible sur {device}', ar: 'بطارية منخفضة في {device}' },
  missing_data: { en: 'No data from {metric} sensor on {device}', fr: 'Aucune donnée du capteur {metric} sur {device}', ar: 'لا توجد بيانات من مستشعر {metric} في {device}' },
  invalid_data: { en: 'Invalid {metric} readings from {device}', fr: 'Mesures invalides ({metric}) de {device}', ar: 'قراءات غير صالحة ({metric}) من {device}' },
};

const prefixes: Record<string, Record<Locale, string>> = {
  alert: { en: '', fr: '', ar: '' },
  reminder: { en: 'Reminder: ', fr: 'Rappel : ', ar: 'تذكير: ' },
  escalation: { en: 'Escalated: ', fr: 'Escalade : ', ar: 'تصعيد: ' },
  recovery: { en: 'Back to normal: ', fr: 'Retour à la normale : ', ar: 'عودة إلى الوضع الطبيعي: ' },
};

const words: Record<string, Record<Locale, string>> = {
  critical: { en: 'CRITICAL', fr: 'CRITIQUE', ar: 'حرج' },
  warning: { en: 'Warning', fr: 'Avertissement', ar: 'تحذير' },
  value: { en: 'Current value', fr: 'Valeur actuelle', ar: 'القيمة الحالية' },
  limit: { en: 'limit', fr: 'limite', ar: 'الحد' },
  location: { en: 'Location', fr: 'Emplacement', ar: 'الموقع' },
  unassigned: { en: 'Unassigned device', fr: 'Appareil non affecté', ar: 'جهاز غير معيّن' },
  resolved: { en: 'The condition has returned to normal.', fr: 'La situation est revenue à la normale.', ar: 'عادت الحالة إلى وضعها الطبيعي.' },
  unacknowledged: { en: 'This alert has not been acknowledged yet.', fr: "Cette alerte n'a pas encore été prise en compte.", ar: 'لم يتم الإقرار بهذا التنبيه بعد.' },
  open_app: { en: 'Open', fr: 'Ouvrir', ar: 'فتح' },
  test_title: { en: 'Test notification', fr: 'Notification de test', ar: 'إشعار تجريبي' },
  test_body: { en: 'This is a test notification from {app}. Your {channel} channel works.', fr: 'Ceci est une notification de test de {app}. Votre canal {channel} fonctionne.', ar: 'هذا إشعار تجريبي من {app}. قناة {channel} تعمل.' },
  reset_title: { en: 'Reset your {app} password', fr: 'Réinitialisez votre mot de passe {app}', ar: 'إعادة تعيين كلمة مرور {app}' },
  reset_body: { en: 'Use this link to choose a new password (valid for 60 minutes): {link}\n\nIf you did not request this, you can ignore this message.', fr: "Utilisez ce lien pour choisir un nouveau mot de passe (valable 60 minutes) : {link}\n\nSi vous n'êtes pas à l'origine de cette demande, ignorez ce message.", ar: 'استخدم هذا الرابط لاختيار كلمة مرور جديدة (صالح لمدة 60 دقيقة): {link}\n\nإذا لم تطلب ذلك، يمكنك تجاهل هذه الرسالة.' },
};

const fill = (tpl: string, vars: Record<string, unknown>) => tpl.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? ''));
const loc = (l: string): Locale => (l === 'fr' || l === 'ar' ? l : 'en');

export const metricName = (key: string | null | undefined, locale: string) => (key && metricNames[key]?.[loc(locale)]) || key || '';
export const word = (key: string, locale: string, vars: Record<string, unknown> = {}) => fill(words[key]?.[loc(locale)] ?? key, vars);

export interface AlertText { title: string; body: string }
export function alertText(
  locale: string,
  kind: 'alert' | 'reminder' | 'escalation' | 'recovery',
  a: { kind: string; severity: string; metric_key?: string | null; unit?: string | null; last_value?: number | null; limit_value?: number | null;
       greenhouse_name?: string | null; farm_name?: string | null; device_name?: string | null },
): AlertText {
  const l = loc(locale);
  const vars = {
    metric: metricName(a.metric_key, l),
    greenhouse: a.greenhouse_name ?? words.unassigned[l],
    device: a.device_name ?? '',
  };
  const title = `${prefixes[kind][l]}${fill(titles[a.kind]?.[l] ?? a.kind, vars)}`;
  const lines: string[] = [];
  if (kind === 'recovery') lines.push(words.resolved[l]);
  else lines.push(`${words[a.severity]?.[l] ?? a.severity}`);
  if (a.last_value != null) {
    const unit = a.unit ? ` ${a.unit}` : '';
    const limit = a.limit_value != null && kind !== 'recovery' ? ` (${words.limit[l]} ${round(a.limit_value)}${unit})` : '';
    lines.push(`${words.value[l]}: ${round(a.last_value)}${unit}${limit}`);
  }
  if (a.greenhouse_name) lines.push(`${words.location[l]}: ${[a.farm_name, a.greenhouse_name].filter(Boolean).join(' › ')}`);
  if (kind === 'reminder' || kind === 'escalation') lines.push(words.unacknowledged[l]);
  return { title, body: lines.join('\n') };
}
const round = (n: number) => String(Math.round(n * 100) / 100);
