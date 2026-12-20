export type SeasonalThemePreference =
  | 'auto'
  | 'default'
  | 'ramadan'
  | 'eid_fitr'
  | 'eid_adha'
  | 'mawlid'
  | 'hijri_new_year'
  | 'new_year'
  | 'amazigh_new_year'
  | 'spring'
  | 'summer'
  | 'autumn'
  | 'winter'
  | 'national';

export type ResolvedSeasonalTheme = Exclude<SeasonalThemePreference, 'auto'>;

export interface SeasonalThemeMeta {
  id: ResolvedSeasonalTheme;
  category: 'classic' | 'occasion' | 'season';
  emoji: string;
  label: { fr: string; ar: string; en: string };
  subtitle: { fr: string; ar: string; en: string };
  greeting: { fr: string; ar: string; en: string } | null;
  invoiceGreeting: string | null; // Displayed on A4 PDF footer when enabled
  swatches: [string, string, string]; // [primary, secondary, softBg]
  bannerGradient: string;
  loginBarGradient: string;
  orbPrimary: string;
  orbSecondary: string;
}

export const SEASONAL_THEMES: Record<ResolvedSeasonalTheme, SeasonalThemeMeta> = {
  default: {
    id: 'default',
    category: 'classic',
    emoji: '🌿',
    label: { fr: 'Classique Agri', ar: 'الكلاسيكي الأصلي', en: 'Classic Agri' },
    subtitle: {
      fr: 'Signature verte professionnelle AGRI BOUTABSSIL',
      ar: 'الهوية الخضراء الرسمية لـ AGRI BOUTABSSIL',
      en: 'Official AGRI BOUTABSSIL signature green'
    },
    greeting: null,
    invoiceGreeting: null,
    swatches: ['#059669', '#0d9488', '#f1f5f9'],
    bannerGradient: 'from-emerald-600 via-teal-600 to-emerald-500',
    loginBarGradient: 'from-emerald-600 via-emerald-500 to-teal-400',
    orbPrimary: 'rgba(16, 185, 129, 0.20)',
    orbSecondary: 'rgba(59, 130, 246, 0.16)'
  },
  ramadan: {
    id: 'ramadan',
    category: 'occasion',
    emoji: '🌙',
    label: { fr: 'Ramadan Mubarak', ar: 'رمضان كريم', en: 'Ramadan Mubarak' },
    subtitle: {
      fr: 'Or royal & émeraude nocturne avec lanternes subtiles',
      ar: 'ذهبي ملكي وأخضر ليلي مع فوانيس وهلال أنيق',
      en: 'Royal gold & nocturnal emerald with subtle lanterns'
    },
    greeting: {
      fr: 'Ramadan Mubarak Kareem — Que ce mois sacré vous apporte paix et baraka',
      ar: 'رمضان مبارك كريم — أعاده الله علينا وعليكم بالخير والبركة',
      en: 'Ramadan Mubarak Kareem — Wishing you peace & blessings'
    },
    invoiceGreeting: 'Ramadan Mubarak Kareem ! AGRI BOUTABSSIL vous souhaite un mois beni plein de baraka.',
    swatches: ['#b45309', '#f59e0b', '#fefce8'],
    bannerGradient: 'from-slate-900 via-emerald-950 to-amber-900',
    loginBarGradient: 'from-amber-500 via-yellow-400 to-emerald-600',
    orbPrimary: 'rgba(245, 158, 11, 0.22)',
    orbSecondary: 'rgba(6, 95, 70, 0.26)'
  },
  eid_fitr: {
    id: 'eid_fitr',
    category: 'occasion',
    emoji: '✨',
    label: { fr: 'Aïd El-Fitr', ar: 'عيد الفطر المبارك', en: 'Eid Al-Fitr' },
    subtitle: {
      fr: 'Émeraude festif & champagne doré aux motifs Zellige',
      ar: 'أخضر زمردي وذهبي احتفالي مع زخرفة زليج مغربية',
      en: 'Festive emerald & gold with subtle Moroccan Zellige'
    },
    greeting: {
      fr: 'Aïd Mubarak Saïd ! Meilleurs vœux de santé, joie et prospérité',
      ar: 'عيد فطر مبارك سعيد — كل عام وأنتم بألف خير',
      en: 'Eid Mubarak Said! Wishing you joy and prosperity'
    },
    invoiceGreeting: 'Aid Al-Fitr Mubarak Said ! AGRI BOUTABSSIL vous presente ses meilleurs voeux.',
    swatches: ['#047857', '#d97706', '#ecfdf5'],
    bannerGradient: 'from-emerald-700 via-teal-700 to-amber-600',
    loginBarGradient: 'from-emerald-500 via-amber-400 to-teal-500',
    orbPrimary: 'rgba(16, 185, 129, 0.24)',
    orbSecondary: 'rgba(245, 158, 11, 0.24)'
  },
  eid_adha: {
    id: 'eid_adha',
    category: 'occasion',
    emoji: '🌟',
    label: { fr: 'Aïd El-Adha', ar: 'عيد الأضحى المبارك', en: 'Eid Al-Adha' },
    subtitle: {
      fr: 'Ambre chaleureux & vert forêt royal avec étoiles dorées',
      ar: 'كهرماني دافئ وأخضر ملكي مع نجوم ذهبية أنيقة',
      en: 'Warm amber & forest royal green with golden stars'
    },
    greeting: {
      fr: 'Aïd Al-Adha Mubarak ! Qu\'Allah bénisse vos récoltes et votre foyer',
      ar: 'عيد أضحى مبارك سعيد — تقبل الله منا ومنكم صالح الأعمال',
      en: 'Eid Al-Adha Mubarak! Wishing you blessings and abundance'
    },
    invoiceGreeting: 'Aid Al-Adha Mubarak Said ! AGRI BOUTABSSIL vous souhaite une excellente fete.',
    swatches: ['#c2410c', '#059669', '#fffbeb'],
    bannerGradient: 'from-amber-700 via-emerald-800 to-amber-600',
    loginBarGradient: 'from-amber-600 via-emerald-500 to-amber-400',
    orbPrimary: 'rgba(217, 119, 6, 0.22)',
    orbSecondary: 'rgba(5, 150, 105, 0.22)'
  },
  mawlid: {
    id: 'mawlid',
    category: 'occasion',
    emoji: '🕌',
    label: { fr: 'Aïd Al-Mawlid', ar: 'عيد المولد النبوي', en: 'Mawlid Nabawi' },
    subtitle: {
      fr: 'Émeraude noble & or doux — célébration du Mawlid An-Nabawi',
      ar: 'أخضر نبيل وذهبي هادئ — ذكرى المولد النبوي الشريف',
      en: 'Noble emerald & soft gold — Prophet\'s Birthday celebration'
    },
    greeting: {
      fr: 'Aïd Al-Mawlid Mubarak — Que cette fête bénie vous apporte paix et lumière',
      ar: 'عيد مولد نبوي مبارك سعيد — اللهم صلّ وسلّم على سيدنا محمد',
      en: 'Eid Al-Mawlid Mubarak — Wishing you blessings, peace and light'
    },
    invoiceGreeting: 'Aid Al-Mawlid An-Nabawi Mubarak ! AGRI BOUTABSSIL vous presente ses meilleurs voeux.',
    swatches: ['#065f46', '#ca8a04', '#f0fdf4'],
    bannerGradient: 'from-emerald-900 via-emerald-700 to-yellow-600',
    loginBarGradient: 'from-emerald-600 via-yellow-400 to-emerald-500',
    orbPrimary: 'rgba(16, 185, 129, 0.22)',
    orbSecondary: 'rgba(202, 138, 4, 0.20)'
  },
  hijri_new_year: {
    id: 'hijri_new_year',
    category: 'occasion',
    emoji: '☪️',
    label: { fr: 'Nouvel An Hégirien', ar: 'رأس السنة الهجرية', en: 'Hijri New Year' },
    subtitle: {
      fr: 'Turquoise profond & bronze doré — 1er Mouharram',
      ar: 'فيروزي عميق وذهبي عتيق — فاتح محرم الحرام',
      en: 'Deep teal & antique gold — 1st of Muharram'
    },
    greeting: {
      fr: 'Bonne Année Hégirienne — Que cette nouvelle année apporte paix et baraka',
      ar: 'سنة هجرية سعيدة — أعادها الله علينا وعليكم بالخير واليُمن والبركات',
      en: 'Happy Islamic New Year — Wishing you peace, blessings and baraka'
    },
    invoiceGreeting: 'Bonne Annee Hegirienne ! AGRI BOUTABSSIL vous souhaite paix, sante et baraka.',
    swatches: ['#0f766e', '#d97706', '#f0fdfa'],
    bannerGradient: 'from-teal-900 via-emerald-800 to-amber-700',
    loginBarGradient: 'from-teal-500 via-amber-400 to-emerald-600',
    orbPrimary: 'rgba(13, 148, 136, 0.22)',
    orbSecondary: 'rgba(217, 119, 6, 0.20)'
  },
  new_year: {
    id: 'new_year',
    category: 'occasion',
    emoji: '🎉',
    label: { fr: 'Nouvel An', ar: 'رأس السنة الميلادية', en: 'New Year' },
    subtitle: {
      fr: 'Bleu nuit royal & or champagne — célébration du Nouvel An',
      ar: 'أزرق ملكي ليلي وذهبي احتفالي — حلول السنة الميلادية الجديدة',
      en: 'Royal midnight blue & champagne gold — New Year celebration'
    },
    greeting: {
      fr: 'Bonne Année ! Meilleurs vœux de santé, réussite et prospérité',
      ar: 'سنة ميلادية سعيدة — كل عام وأنتم بألف خير ونجاح وتوفيق',
      en: 'Happy New Year! Wishing you health, success and prosperity'
    },
    invoiceGreeting: 'Bonne et heureuse annee ! AGRI BOUTABSSIL vous souhaite succes et prosperite.',
    swatches: ['#1e3a8a', '#d97706', '#f8fafc'],
    bannerGradient: 'from-indigo-900 via-blue-800 to-amber-600',
    loginBarGradient: 'from-indigo-500 via-amber-400 to-blue-600',
    orbPrimary: 'rgba(59, 130, 246, 0.22)',
    orbSecondary: 'rgba(217, 119, 6, 0.20)'
  },
  amazigh_new_year: {
    id: 'amazigh_new_year',
    category: 'occasion',
    emoji: 'ⵣ',
    label: { fr: 'Yennayer (Amazigh)', ar: 'السنة الأمازيغية', en: 'Amazigh New Year' },
    subtitle: {
      fr: 'Bleu cobalt, vert & safran doré — Assegas Ameggaz',
      ar: 'أزرق أطلسي وأخضر وزعفراني ذهبي — أسكاس أماكاز',
      en: 'Cobalt blue, green & saffron gold — Assegas Ameggaz'
    },
    greeting: {
      fr: 'Assegas Ameggaz — Joyeux Nouvel An Amazigh (Yennayer)',
      ar: 'أسكاس أماكاز — سنة أمازيغية سعيدة بالخير والبركة (إيض يناير)',
      en: 'Assegas Ameggaz — Happy Amazigh New Year (Yennayer)'
    },
    invoiceGreeting: 'Assegas Ameggaz ! AGRI BOUTABSSIL vous souhaite un joyeux Nouvel An Amazigh.',
    swatches: ['#0369a1', '#d97706', '#16a34a'],
    bannerGradient: 'from-sky-700 via-emerald-600 to-amber-500',
    loginBarGradient: 'from-sky-500 via-emerald-500 to-amber-400',
    orbPrimary: 'rgba(2, 132, 199, 0.22)',
    orbSecondary: 'rgba(217, 119, 6, 0.20)'
  },
  spring: {
    id: 'spring',
    category: 'season',
    emoji: '🌸',
    label: { fr: 'Printemps', ar: 'فصل الربيع', en: 'Spring' },
    subtitle: {
      fr: 'Vert prairie frais & touches florales — saison des semis',
      ar: 'أخضر ربيعي منعش ولمسات زهرية — موسم الغرس والنمو',
      en: 'Fresh meadow green & floral accents — planting season'
    },
    greeting: {
      fr: 'Saison de Printemps — Excellente campagne agricole & floraison',
      ar: 'موسم الربيع — موسم فلاحي مثمر ومليء بالخير والعطاء',
      en: 'Spring Season — Wishing you a thriving agricultural season'
    },
    invoiceGreeting: null,
    swatches: ['#16a34a', '#ec4899', '#f0fdf4'],
    bannerGradient: 'from-emerald-500 via-green-500 to-pink-500',
    loginBarGradient: 'from-green-500 via-emerald-400 to-pink-400',
    orbPrimary: 'rgba(34, 197, 94, 0.20)',
    orbSecondary: 'rgba(236, 72, 153, 0.16)'
  },
  summer: {
    id: 'summer',
    category: 'season',
    emoji: '☀️',
    label: { fr: 'Été & Moisson', ar: 'فصل الصيف والحصاد', en: 'Summer & Harvest' },
    subtitle: {
      fr: 'Or solaire & olive agricole — saison d\'irrigation et récolte',
      ar: 'ذهبي شمسي وزيتوني فلاحي — موسم السقي والحصاد',
      en: 'Sunlit gold & olive — irrigation & harvest peak'
    },
    greeting: {
      fr: 'Saison d\'Été — Bonne récolte et pleine performance solaire',
      ar: 'موسم الصيف — حصاد وفير وموسم ناجح بإذن الله',
      en: 'Summer Season — Great harvest and peak solar performance'
    },
    invoiceGreeting: null,
    swatches: ['#d97706', '#0d9488', '#fffbeb'],
    bannerGradient: 'from-amber-500 via-orange-500 to-emerald-600',
    loginBarGradient: 'from-amber-500 via-orange-400 to-teal-500',
    orbPrimary: 'rgba(245, 158, 11, 0.22)',
    orbSecondary: 'rgba(13, 148, 136, 0.18)'
  },
  autumn: {
    id: 'autumn',
    category: 'season',
    emoji: '🍂',
    label: { fr: 'Automne', ar: 'فصل الخريف', en: 'Autumn' },
    subtitle: {
      fr: 'Terre cuite & ambre doux — saison des labours',
      ar: 'ألوان ترابية دافئة وكهرماني — موسم الحرث والاستعداد',
      en: 'Warm terracotta & amber — tilling and preparation season'
    },
    greeting: {
      fr: 'Saison d\'Automne — Bonne préparation des terres et labours',
      ar: 'موسم الخريف — بداية موفقة لموسم الحرث والفلاحة',
      en: 'Autumn Season — Productive land preparation ahead'
    },
    invoiceGreeting: null,
    swatches: ['#c2410c', '#b45309', '#fff7ed'],
    bannerGradient: 'from-orange-700 via-amber-700 to-stone-700',
    loginBarGradient: 'from-orange-600 via-amber-500 to-yellow-600',
    orbPrimary: 'rgba(234, 88, 12, 0.18)',
    orbSecondary: 'rgba(180, 83, 9, 0.18)'
  },
  winter: {
    id: 'winter',
    category: 'season',
    emoji: '❄️',
    label: { fr: 'Hiver', ar: 'فصل الشتاء', en: 'Winter' },
    subtitle: {
      fr: 'Bleu glacial & ardoise sereine — saison des pluies',
      ar: 'أزرق شتوي هادئ وسماوي — موسم الغيث والأمطار',
      en: 'Crisp winter blue & calm slate — rainy season'
    },
    greeting: {
      fr: 'Saison d\'Hiver — Que la pluie apporte abondance à nos terres',
      ar: 'فصل الشتاء — اللهم اسقنا الغيث وبارك لنا في أراضينا',
      en: 'Winter Season — Wishing abundant rain and rich harvests'
    },
    invoiceGreeting: null,
    swatches: ['#0284c7', '#38bdf8', '#f0f9ff'],
    bannerGradient: 'from-sky-700 via-blue-700 to-cyan-600',
    loginBarGradient: 'from-sky-600 via-cyan-500 to-blue-600',
    orbPrimary: 'rgba(14, 165, 233, 0.20)',
    orbSecondary: 'rgba(59, 130, 246, 0.18)'
  },
  national: {
    id: 'national',
    category: 'occasion',
    emoji: '🇲🇦',
    label: { fr: 'Fête Nationale 🇲🇦', ar: 'الأعياد الوطنية 🇲🇦', en: 'National Day 🇲🇦' },
    subtitle: {
      fr: 'Rouge rubis & étoile émeraude — Fête du Trône, Marche Verte & Indépendance',
      ar: 'أحمر مغربي ونجمة خضراء — عيد العرش، المسيرة الخضراء والاستقلال',
      en: 'Moroccan crimson & emerald star — National celebrations'
    },
    greeting: {
      fr: 'Bonne Fête Nationale ! Vive le Maroc — Fierté & Prospérité',
      ar: 'عيد وطني مجيد — حفظ الله المغرب وبارك في خيراته 🇲🇦',
      en: 'Happy Moroccan National Holiday! Pride & Prosperity'
    },
    invoiceGreeting: 'Bonne Fete Nationale ! AGRI BOUTABSSIL fier d\'accompagner l\'agriculture marocaine.',
    swatches: ['#b91c1c', '#047857', '#fef2f2'],
    bannerGradient: 'from-red-700 via-red-800 to-emerald-800',
    loginBarGradient: 'from-red-600 via-red-500 to-emerald-600',
    orbPrimary: 'rgba(220, 38, 38, 0.18)',
    orbSecondary: 'rgba(5, 150, 105, 0.20)'
  }
};

export interface HijriDateInfo {
  year: number;
  month: number;
  day: number;
  formattedFr: string;
  formattedAr: string;
}

export function getHijriDateInfo(date: Date = new Date()): HijriDateInfo | null {
  const calendars = ['islamic-umalqura', 'islamic-civil', 'islamic'];
  for (const cal of calendars) {
    try {
      const parts = new Intl.DateTimeFormat(`en-u-ca-${cal}`, {
        day: 'numeric',
        month: 'numeric',
        year: 'numeric',
        timeZone: 'Africa/Casablanca'
      }).formatToParts(date);

      const day = parseInt(parts.find((p) => p.type === 'day')?.value || '', 10);
      const month = parseInt(parts.find((p) => p.type === 'month')?.value || '', 10);
      const year = parseInt(parts.find((p) => p.type === 'year')?.value || '', 10);

      if (!isNaN(day) && !isNaN(month) && !isNaN(year) && month >= 1 && month <= 12) {
        const formattedFr = new Intl.DateTimeFormat(`fr-MA-u-ca-${cal}`, {
          day: 'numeric',
          month: 'long',
          year: 'numeric',
          timeZone: 'Africa/Casablanca'
        }).format(date);
        const formattedAr = new Intl.DateTimeFormat(`ar-MA-u-ca-${cal}`, {
          day: 'numeric',
          month: 'long',
          year: 'numeric',
          timeZone: 'Africa/Casablanca'
        }).format(date);
        return { year, month, day, formattedFr, formattedAr };
      }
    } catch {
      // Try next Islamic calendar variant
    }
  }
  return null;
}

export function detectAutoSeasonalTheme(date: Date = new Date()): ResolvedSeasonalTheme {
  // 1. Check Islamic (Hijri) Major Occasions first (highest priority)
  const hijri = getHijriDateInfo(date);
  if (hijri) {
    if (hijri.month === 9) return 'ramadan'; // Entire month of Ramadan
    if (hijri.month === 10 && hijri.day >= 1 && hijri.day <= 5) return 'eid_fitr'; // Eid Al-Fitr (1–5 Shawwal)
    if (hijri.month === 12 && hijri.day >= 8 && hijri.day <= 14) return 'eid_adha'; // Eid Al-Adha (8–14 Dhu al-Hijjah)
    if (hijri.month === 3 && hijri.day >= 11 && hijri.day <= 14) return 'mawlid'; // Mawlid Nabawi (11–14 Rabi' al-Awwal)
    if (hijri.month === 1 && hijri.day >= 1 && hijri.day <= 3) return 'hijri_new_year'; // Hijri New Year (1–3 Muharram)
  }

  // 2. Check Fixed Cultural & Moroccan National Holidays (Casablanca date)
  const dateStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Casablanca' }).format(date);
  const [, mStr, dStr] = dateStr.split('-');
  const month = parseInt(mStr, 10);
  const day = parseInt(dStr, 10);

  // Gregorian New Year (31 Dec – 2 Jan)
  if ((month === 12 && day === 31) || (month === 1 && day >= 1 && day <= 2)) {
    return 'new_year';
  }

  // Amazigh New Year / Yennayer (13–15 Jan, official Moroccan holiday on 14 Jan)
  if (month === 1 && day >= 13 && day <= 15) {
    return 'amazigh_new_year';
  }

  if (
    (month === 7 && day >= 29 && day <= 31) ||   // Fête du Trône (30 juillet)
    (month === 11 && day >= 5 && day <= 7) ||    // Marche Verte (6 novembre)
    (month === 11 && day >= 17 && day <= 19)     // Fête de l'Indépendance (18 novembre)
  ) {
    return 'national';
  }

  // 3. Astronomical Seasons
  const md = month * 100 + day;
  if (md >= 320 && md <= 620) return 'spring';
  if (md >= 621 && md <= 921) return 'summer';
  if (md >= 922 && md <= 1220) return 'autumn';
  return 'winter';
}

export function resolveSeasonalTheme(preference?: string | null, date: Date = new Date()): ResolvedSeasonalTheme {
  if (!preference || preference === 'auto') {
    return detectAutoSeasonalTheme(date);
  }
  if (preference in SEASONAL_THEMES) {
    return preference as ResolvedSeasonalTheme;
  }
  return 'default';
}

export function applySeasonalThemeToDOM(resolved: ResolvedSeasonalTheme, effectsEnabled: boolean = true) {
  const root = document.documentElement;
  if (resolved === 'default') {
    root.removeAttribute('data-seasonal-theme');
  } else {
    root.setAttribute('data-seasonal-theme', resolved);
  }
  root.setAttribute('data-seasonal-effects', effectsEnabled ? 'on' : 'off');
}
