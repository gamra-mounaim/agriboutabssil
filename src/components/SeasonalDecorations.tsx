import React, { useState } from 'react';
import { X, Sparkles } from 'lucide-react';
import { ResolvedSeasonalTheme, SEASONAL_THEMES } from '../utils/seasonalTheme';
import { cn } from '../utils';

/**
 * Subtle, non-intrusive top-edge and corner SVG decorations tailored to each season & occasion.
 * Pure GPU-accelerated SVG/CSS — zero JS loops, zero lag, pointer-events-none.
 */
export function SeasonalAmbientLayer({
  themeId,
  enabled = true
}: {
  themeId: ResolvedSeasonalTheme;
  enabled?: boolean;
}) {
  if (!enabled || themeId === 'default') return null;

  return (
    <div className="fixed inset-0 pointer-events-none overflow-hidden z-[1] select-none" aria-hidden="true">
      {/* Subtle Top Theme Hairline Ribbon */}
      <div className={cn('w-full h-[3px] bg-gradient-to-r opacity-85', SEASONAL_THEMES[themeId].loginBarGradient)} />

      {/* 🌙 RAMADAN: Moroccan Hanging Brass Lanterns + Crescent & Stars */}
      {themeId === 'ramadan' && (
        <>
          <div className="absolute top-0 right-10 sm:right-24 flex items-start gap-7 opacity-55 dark:opacity-75">
            {/* Lantern 1 */}
            <svg width="34" height="86" viewBox="0 0 34 86" fill="none" className="animate-seasonal-sway">
              <line x1="17" y1="0" x2="17" y2="28" stroke="#d97706" strokeWidth="1.2" strokeOpacity="0.7" />
              <path d="M12 28H22L25 36L22 60H12L9 36L12 28Z" fill="url(#ramadanLantern1)" stroke="#f59e0b" strokeWidth="1.3" />
              <path d="M14 25C14 23 20 23 20 25L22 28H12L14 25Z" fill="#d97706" />
              <circle cx="17" cy="46" r="4" fill="#fef08a" fillOpacity="0.85" />
              <path d="M14 60L17 69L20 60H14Z" fill="#d97706" />
              <defs>
                <linearGradient id="ramadanLantern1" x1="17" y1="28" x2="17" y2="60" gradientUnits="userSpaceOnUse">
                  <stop stopColor="#f59e0b" stopOpacity="0.35" />
                  <stop offset="1" stopColor="#b45309" stopOpacity="0.65" />
                </linearGradient>
              </defs>
            </svg>
            {/* Smaller Lantern 2 */}
            <svg width="26" height="64" viewBox="0 0 26 64" fill="none" className="animate-seasonal-sway hidden sm:block" style={{ animationDelay: '-2.2s' }}>
              <line x1="13" y1="0" x2="13" y2="18" stroke="#d97706" strokeWidth="1.1" strokeOpacity="0.65" />
              <path d="M9 18H17L19 25L17 44H9L7 25L9 18Z" fill="#f59e0b" fillOpacity="0.28" stroke="#f59e0b" strokeWidth="1.2" />
              <circle cx="13" cy="32" r="3" fill="#fef08a" fillOpacity="0.9" />
              <path d="M11 44L13 51L15 44H11Z" fill="#d97706" />
            </svg>
          </div>

          {/* Crescent + Twinkling Stars top-left of main area */}
          <div className="absolute top-5 left-28 md:left-[310px] opacity-40 dark:opacity-60 flex items-center gap-3">
            <svg width="26" height="26" viewBox="0 0 24 24" fill="none" className="animate-seasonal-float">
              <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" fill="#f59e0b" fillOpacity="0.55" stroke="#d97706" strokeWidth="1.4" />
            </svg>
            <svg width="11" height="11" viewBox="0 0 12 12" fill="#f59e0b" className="animate-seasonal-twinkle">
              <path d="M6 0L7.4 4.6L12 6L7.4 7.4L6 12L4.6 7.4L0 6L4.6 4.6L6 0Z" />
            </svg>
          </div>
        </>
      )}

      {/* ✨ EID AL-FITR & EID AL-ADHA: Moroccan 8-Point Zellige Star Geometry & Golden Sparkles */}
      {(themeId === 'eid_fitr' || themeId === 'eid_adha') && (
        <>
          <svg className="absolute top-2 right-12 opacity-20 dark:opacity-35 w-44 h-44" viewBox="0 0 160 160" fill="none">
            <g stroke={themeId === 'eid_fitr' ? '#10b981' : '#f59e0b'} strokeWidth="1.2">
              <rect x="44" y="44" width="72" height="72" rx="4" />
              <rect x="44" y="44" width="72" height="72" rx="4" transform="rotate(45 80 80)" />
              <circle cx="80" cy="80" r="22" stroke="#f59e0b" strokeDasharray="3 3" />
              <path d="M80 28L85 68L125 80L85 92L80 132L75 92L35 80L75 68L80 28Z" fill="#f59e0b" fillOpacity="0.12" />
            </g>
          </svg>
          <div className="absolute top-6 right-56 flex gap-5 opacity-55">
            <svg width="14" height="14" viewBox="0 0 14 14" fill="#f59e0b" className="animate-seasonal-twinkle">
              <path d="M7 0L8.6 5.4L14 7L8.6 8.6L7 14L5.4 8.6L0 7L5.4 5.4L7 0Z" />
            </svg>
            <svg width="10" height="10" viewBox="0 0 14 14" fill="#10b981" className="animate-seasonal-twinkle" style={{ animationDelay: '-1.5s' }}>
              <path d="M7 0L8.6 5.4L14 7L8.6 8.6L7 14L5.4 8.6L0 7L5.4 5.4L7 0Z" />
            </svg>
          </div>
        </>
      )}

      {/* 🌸 SPRING: Delicate Botanical Blossoms & Leaves */}
      {themeId === 'spring' && (
        <div className="absolute top-0 right-16 flex gap-10 opacity-45 dark:opacity-55">
          {[0, 1, 2].map((i) => (
            <svg
              key={i}
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              className="animate-seasonal-drift"
              style={{ animationDelay: `${i * -3.5}s`, animationDuration: `${11 + i * 2}s` }}
            >
              <path
                d="M12 2C14 7 19 8 19 13C19 17 15.5 20 12 20C8.5 20 5 17 5 13C5 8 10 7 12 2Z"
                fill={i % 2 === 0 ? '#f472b6' : '#22c55e'}
                fillOpacity="0.45"
              />
            </svg>
          ))}
        </div>
      )}

      {/* ☀️ SUMMER: Subtle Warm Sun Rays in Top Right Corner */}
      {themeId === 'summer' && (
        <svg className="absolute -top-8 -right-8 w-44 h-44 opacity-25 dark:opacity-30 animate-seasonal-float" viewBox="0 0 160 160" fill="none">
          <circle cx="115" cy="45" r="32" fill="url(#summerSun)" />
          <g stroke="#f59e0b" strokeWidth="2" strokeLinecap="round" strokeOpacity="0.55">
            <line x1="115" y1="2" x2="115" y2="10" />
            <line x1="65" y1="45" x2="75" y2="45" />
            <line x1="80" y1="15" x2="87" y2="22" />
            <line x1="80" y1="78" x2="87" y2="71" />
            <line x1="115" y1="84" x2="115" y2="94" />
          </g>
          <defs>
            <radialGradient id="summerSun">
              <stop stopColor="#fbbf24" stopOpacity="0.9" />
              <stop offset="1" stopColor="#f59e0b" stopOpacity="0" />
            </radialGradient>
          </defs>
        </svg>
      )}

      {/* 🍂 AUTUMN: Gently Drifting Warm Leaves */}
      {themeId === 'autumn' && (
        <div className="absolute top-0 right-20 flex gap-12 opacity-45 dark:opacity-55">
          {[0, 1, 2].map((i) => (
            <svg
              key={i}
              width="22"
              height="22"
              viewBox="0 0 24 24"
              fill="none"
              className="animate-seasonal-drift"
              style={{ animationDelay: `${i * -3.7}s`, animationDuration: `${12 + i * 2}s` }}
            >
              <path
                d="M17 8C8 10 5.9 16.17 3.82 21.34L5.71 22l1-2.3A4.49 4.49 0 0 0 8 20C19 20 22 3 22 3c-1 2-8 2.25-13 3.25S2 11.5 2 13.5s1.75 3.75 1.75 3.75C7 8 17 8 17 8Z"
                fill={i === 1 ? '#d97706' : '#ea580c'}
                fillOpacity="0.5"
              />
            </svg>
          ))}
        </div>
      )}

      {/* ❄️ WINTER: Crisp Drifting Snowflakes / Raindrops */}
      {themeId === 'winter' && (
        <div className="absolute top-0 right-16 flex gap-10 opacity-45 dark:opacity-60">
          {[0, 1, 2, 3].map((i) => (
            <svg
              key={i}
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="#38bdf8"
              strokeWidth="1.8"
              strokeLinecap="round"
              className="animate-seasonal-drift"
              style={{ animationDelay: `${i * -2.8}s`, animationDuration: `${10 + i * 1.8}s` }}
            >
              <line x1="12" y1="2" x2="12" y2="22" />
              <line x1="2" y1="12" x2="22" y2="12" />
              <line x1="4.93" y1="4.93" x2="19.07" y2="19.07" />
              <line x1="19.07" y1="4.93" x2="4.93" y2="19.07" />
            </svg>
          ))}
        </div>
      )}

      {/* 🇲🇦 NATIONAL: Subtle Moroccan Emerald Star Accent */}
      {themeId === 'national' && (
        <svg className="absolute top-3 right-16 w-20 h-20 opacity-20 dark:opacity-30 animate-seasonal-float" viewBox="0 0 100 100" fill="none">
          <polygon
            points="50,8 62,40 96,40 68,60 79,92 50,72 21,92 32,60 4,40 38,40"
            stroke="#059669"
            strokeWidth="4"
            fill="none"
          />
        </svg>
      )}

      {/* 🕌 MAWLID & ☪️ HIJRI NEW YEAR: Subtle Crescent + Geometric Zellige Sparkles */}
      {(themeId === 'mawlid' || themeId === 'hijri_new_year') && (
        <>
          <svg className="absolute top-2 right-12 opacity-22 dark:opacity-35 w-40 h-40" viewBox="0 0 160 160" fill="none">
            <g stroke={themeId === 'mawlid' ? '#10b981' : '#0d9488'} strokeWidth="1.2">
              <rect x="44" y="44" width="72" height="72" rx="6" />
              <rect x="44" y="44" width="72" height="72" rx="6" transform="rotate(45 80 80)" />
              <circle cx="80" cy="80" r="24" stroke="#ca8a04" strokeDasharray="3 3" />
            </g>
            <path
              d="M92 66A16 16 0 1 1 72 86A12 12 0 0 0 92 66Z"
              fill="#eab308"
              fillOpacity="0.35"
              stroke="#ca8a04"
              strokeWidth="1.1"
            />
          </svg>
          <div className="absolute top-7 right-52 flex gap-5 opacity-55">
            <svg width="13" height="13" viewBox="0 0 14 14" fill="#eab308" className="animate-seasonal-twinkle">
              <path d="M7 0L8.6 5.4L14 7L8.6 8.6L7 14L5.4 8.6L0 7L5.4 5.4L7 0Z" />
            </svg>
            <svg width="9" height="9" viewBox="0 0 14 14" fill="#10b981" className="animate-seasonal-twinkle" style={{ animationDelay: '-1.6s' }}>
              <path d="M7 0L8.6 5.4L14 7L8.6 8.6L7 14L5.4 8.6L0 7L5.4 5.4L7 0Z" />
            </svg>
          </div>
        </>
      )}

      {/* 🎉 GREGORIAN NEW YEAR: Champagne Gold & Sapphire Starbursts */}
      {themeId === 'new_year' && (
        <div className="absolute top-4 right-14 flex items-start gap-8 opacity-55 dark:opacity-75">
          {[
            { size: 20, color: '#f59e0b', delay: '0s' },
            { size: 12, color: '#60a5fa', delay: '-1.1s' },
            { size: 16, color: '#fbbf24', delay: '-2.1s' },
            { size: 10, color: '#93c5fd', delay: '-0.6s' }
          ].map((s, i) => (
            <svg
              key={i}
              width={s.size}
              height={s.size}
              viewBox="0 0 20 20"
              fill={s.color}
              className={i % 2 === 0 ? 'animate-seasonal-twinkle' : 'animate-seasonal-float'}
              style={{ animationDelay: s.delay, marginTop: `${(i % 3) * 14}px` }}
            >
              <path d="M10 0L12 7.5L20 10L12 12.5L10 20L8 12.5L0 10L8 7.5L10 0Z" />
            </svg>
          ))}
        </div>
      )}

      {/* ⵣ AMAZIGH NEW YEAR (YENNAYER): Subtle Geometric Tifinagh / Diamond Motifs */}
      {themeId === 'amazigh_new_year' && (
        <svg className="absolute top-3 right-12 w-36 h-24 opacity-28 dark:opacity-45 animate-seasonal-float" viewBox="0 0 140 90" fill="none">
          <g strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <line x1="70" y1="12" x2="70" y2="78" stroke="#d97706" />
            <path d="M50 18C50 30 62 36 70 36C78 36 90 30 90 18" stroke="#0284c7" />
            <path d="M50 72C50 60 62 54 70 54C78 54 90 60 90 72" stroke="#16a34a" />
            <polygon points="24,45 34,35 44,45 34,55" stroke="#0284c7" strokeWidth="1.6" />
            <polygon points="96,45 106,35 116,45 106,55" stroke="#16a34a" strokeWidth="1.6" />
          </g>
        </svg>
      )}
    </div>
  );
}

/**
 * Slim, executive, dismissible seasonal greeting pill for the top header bar.
 */
export function SeasonalHeaderPill({
  themeId,
  language,
  enabled = true
}: {
  themeId: ResolvedSeasonalTheme;
  language: 'fr' | 'ar' | 'en';
  enabled?: boolean;
}) {
  const [dismissedTheme, setDismissedTheme] = useState<string | null>(null);
  const meta = SEASONAL_THEMES[themeId];

  if (!enabled || themeId === 'default' || !meta?.greeting || dismissedTheme === themeId) {
    return null;
  }

  return (
    <div
      className={cn(
        'hidden xl:inline-flex items-center gap-2.5 px-3.5 py-1.5 rounded-full text-[11px] font-bold text-white shadow-sm bg-gradient-to-r max-w-[460px] transition-all',
        meta.bannerGradient
      )}
    >
      <span className="text-sm leading-none shrink-0">{meta.emoji}</span>
      <span className="truncate" dir="auto">
        {meta.greeting[language] || meta.greeting.fr}
      </span>
      <button
        type="button"
        onClick={() => setDismissedTheme(themeId)}
        className="p-0.5 rounded-full hover:bg-white/20 text-white/80 hover:text-white transition-colors shrink-0"
        title={language === 'ar' ? 'إخفاء' : 'Masquer'}
      >
        <X className="w-3 h-3" />
      </button>
    </div>
  );
}

/**
 * Refined occasion welcome badge on the Login screen.
 */
export function SeasonalLoginBadge({
  themeId,
  language,
  enabled = true
}: {
  themeId: ResolvedSeasonalTheme;
  language: 'fr' | 'ar' | 'en';
  enabled?: boolean;
}) {
  const meta = SEASONAL_THEMES[themeId];
  if (!enabled || themeId === 'default' || !meta?.greeting) return null;

  return (
    <div
      className={cn(
        'mt-3 px-4 py-2 rounded-2xl text-xs font-black text-white bg-gradient-to-r shadow-md flex items-center justify-center gap-2 text-center',
        meta.bannerGradient
      )}
    >
      <Sparkles className="w-3.5 h-3.5 shrink-0 opacity-90" />
      <span dir="auto">{meta.greeting[language] || meta.greeting.fr}</span>
    </div>
  );
}
