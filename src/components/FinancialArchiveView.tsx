import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import {
  Archive,
  Calendar,
  CalendarDays,
  TrendingUp,
  TrendingDown,
  DollarSign,
  Printer,
  RefreshCw,
  Eye,
  X,
  CheckCircle2,
  Clock,
  Sparkles,
  ShoppingCart,
  Users,
  Wallet,
  AlertTriangle,
  ArrowUpRight,
  ArrowDownRight,
  FileText,
  Save,
  Award,
  RotateCcw,
  Tag,
  StickyNote,
  BarChart3,
  Layers
} from 'lucide-react';
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip as ReChartsTooltip,
  ResponsiveContainer,
  Legend
} from 'recharts';
import { api } from '../services/apiService';
import { generatePeriodArchiveReportPDF } from '../services/invoiceService';
import { formatNumber, cn } from '../utils';
import { useAuthStore, useStore } from '../store/useStore';
import { translations } from '../translations';

export interface ArchivedReport {
  id: string;
  periodType: 'monthly' | 'yearly';
  year: number;
  month: number | null;
  periodKey: string;
  status: 'final' | 'live';
  totalRevenue: number;
  grossSales: number;
  totalReturns: number;
  totalDiscount: number;
  netProfit: number;
  profitMargin: number;
  transactionsCount: number;
  returnsCount: number;
  avgBasket: number;
  cashSales: number;
  cardSales: number;
  checkSales: number;
  debtSales: number;
  customerPayments: number;
  supplierPayments: number;
  damagesLoss: number;
  damagesCount: number;
  netCashFlow: number;
  profitBreakdown: {
    cash: number;
    debt: number;
    check: number;
    card: number;
    remise: number;
    total: number;
  };
  topProducts: Array<{
    id: string;
    name: string;
    qty: number;
    totalRevenue: number;
    profit: number;
  }>;
  topCustomers: Array<{
    id: string;
    name: string;
    transactionsCount: number;
    totalSpent: number;
  }>;
  monthlyBreakdown?: Array<{
    month: number;
    revenue: number;
    profit: number;
    transactions: number;
    returns: number;
    damages: number;
  }> | null;
  notes: string;
  generatedAt?: string;
  updatedAt?: string;
}

interface ArchivePayload {
  now: { year: number; month: number; day: number; dateStr: string };
  availableYears: number[];
  currentMonth: ArchivedReport;
  currentYear: ArchivedReport;
  archivedMonthly: ArchivedReport[];
  archivedYearly: ArchivedReport[];
}

const MONTHS_FR = [
  'Janvier', 'Février', 'Mars', 'Avril', 'Mai', 'Juin',
  'Juillet', 'Août', 'Septembre', 'Octobre', 'Novembre', 'Décembre'
];
const MONTHS_SHORT_FR = ['Jan', 'Fév', 'Mar', 'Avr', 'Mai', 'Jun', 'Jul', 'Aoû', 'Sep', 'Oct', 'Nov', 'Déc'];

const MONTHS_AR = [
  'يناير', 'فبراير', 'مارس', 'أبريل', 'ماي', 'يونيو',
  'يوليوز', 'غشت', 'شتنبر', 'أكتوبر', 'نونبر', 'دجنبر'
];

const MONTHS_EN = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
];

export default function FinancialArchiveView({
  permissions,
  currency
}: {
  permissions: any;
  currency?: string;
}) {
  const { language } = useAuthStore();
  const { settings, setMessage } = useStore();
  const t = translations[language];
  const isAr = language === 'ar';
  const cur = currency || t.currency || 'DH';
  const canSeeProfits = Boolean(permissions?.profits || permissions?.financialsProfits);

  const [data, setData] = useState<ArchivePayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<'monthly' | 'yearly'>('monthly');
  const [selectedYear, setSelectedYear] = useState<number | 'all'>('all');
  const [selectedReport, setSelectedReport] = useState<ArchivedReport | null>(null);
  const [regeneratingId, setRegeneratingId] = useState<string | null>(null);
  const [notesDraft, setNotesDraft] = useState('');
  const [savingNotes, setSavingNotes] = useState(false);

  const getMonthName = useCallback((m: number, short = false) => {
    const idx = Math.max(0, Math.min(11, m - 1));
    if (language === 'ar') return MONTHS_AR[idx];
    if (language === 'en') return short ? MONTHS_EN[idx].slice(0, 3) : MONTHS_EN[idx];
    return short ? MONTHS_SHORT_FR[idx] : MONTHS_FR[idx];
  }, [language]);

  const getPeriodLabel = useCallback((report: ArchivedReport) => {
    if (report.periodType === 'yearly') {
      return isAr ? `سنة ${report.year}` : language === 'en' ? `Year ${report.year}` : `Année ${report.year}`;
    }
    return `${getMonthName(report.month || 1)} ${report.year}`;
  }, [getMonthName, isAr, language]);

  const fetchArchive = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setError(null);
    try {
      const res: ArchivePayload = await api.getFinancialReportsArchive();
      setData(res);
      setSelectedYear((prev) => {
        if (prev === 'all' && res.availableYears?.length > 0) {
          return res.availableYears[0];
        }
        return prev;
      });
    } catch (err: any) {
      console.error('Archive fetch error:', err);
      setError(err?.message || (isAr ? 'تعذر تحميل الأرشيف' : 'Impossible de charger les archives'));
    } finally {
      setLoading(false);
    }
  }, [isAr]);

  useEffect(() => {
    fetchArchive();
  }, [fetchArchive]);

  useEffect(() => {
    if (selectedReport) {
      setNotesDraft(selectedReport.notes || '');
    }
  }, [selectedReport]);

  // Combine live current month + archived monthly reports (deduplicated)
  const allMonthlyReports = useMemo(() => {
    if (!data) return [];
    const list: ArchivedReport[] = [];
    if (data.currentMonth) list.push(data.currentMonth);
    for (const r of data.archivedMonthly || []) {
      if (!list.some((x) => x.periodKey === r.periodKey)) {
        list.push(r);
      }
    }
    return list.sort((a, b) => (b.year - a.year) || ((b.month || 0) - (a.month || 0)));
  }, [data]);

  // Combine live current year + archived yearly reports (deduplicated)
  const allYearlyReports = useMemo(() => {
    if (!data) return [];
    const list: ArchivedReport[] = [];
    if (data.currentYear) list.push(data.currentYear);
    for (const r of data.archivedYearly || []) {
      if (!list.some((x) => x.periodKey === r.periodKey)) {
        list.push(r);
      }
    }
    return list.sort((a, b) => b.year - a.year);
  }, [data]);

  const filteredMonthlyReports = useMemo(() => {
    if (selectedYear === 'all') return allMonthlyReports;
    return allMonthlyReports.filter((r) => r.year === selectedYear);
  }, [allMonthlyReports, selectedYear]);

  // Month-over-Month lookup map
  const monthlyByKey = useMemo(() => {
    const map = new Map<string, ArchivedReport>();
    allMonthlyReports.forEach((r) => map.set(r.periodKey, r));
    return map;
  }, [allMonthlyReports]);

  const getPreviousMonthDelta = (report: ArchivedReport): number | null => {
    if (report.periodType !== 'monthly' || !report.month) return null;
    const prevY = report.month === 1 ? report.year - 1 : report.year;
    const prevM = report.month === 1 ? 12 : report.month - 1;
    const prevKey = `${prevY}-${String(prevM).padStart(2, '0')}`;
    const prev = monthlyByKey.get(prevKey);
    if (!prev || prev.totalRevenue <= 0) return null;
    return ((report.totalRevenue - prev.totalRevenue) / prev.totalRevenue) * 100;
  };

  // Chart data for selected year (or latest year if 'all')
  const chartYear = useMemo(() => {
    if (selectedYear !== 'all') return selectedYear;
    return data?.availableYears?.[0] || new Date().getFullYear();
  }, [selectedYear, data]);

  const chartYearReport = useMemo(() => {
    return allYearlyReports.find((r) => r.year === chartYear) || null;
  }, [allYearlyReports, chartYear]);

  const chartData = useMemo(() => {
    const byMonth = new Map<number, { revenue: number; profit: number; transactions: number }>();
    if (chartYearReport?.monthlyBreakdown?.length) {
      chartYearReport.monthlyBreakdown.forEach((m) => {
        byMonth.set(m.month, { revenue: m.revenue, profit: m.profit, transactions: m.transactions });
      });
    } else {
      allMonthlyReports
        .filter((r) => r.year === chartYear && r.month)
        .forEach((r) => {
          byMonth.set(r.month!, { revenue: r.totalRevenue, profit: r.netProfit, transactions: r.transactionsCount });
        });
    }
    return Array.from({ length: 12 }, (_, idx) => {
      const m = idx + 1;
      const entry = byMonth.get(m);
      return {
        month: m,
        name: getMonthName(m, true),
        revenue: entry?.revenue || 0,
        profit: entry?.profit || 0,
        transactions: entry?.transactions || 0
      };
    });
  }, [chartYearReport, allMonthlyReports, chartYear, getMonthName]);

  const bestMonthOfChartYear = useMemo(() => {
    const nonZero = chartData.filter((d) => d.revenue > 0);
    if (nonZero.length === 0) return null;
    return nonZero.reduce((best, curItem) => (curItem.revenue > best.revenue ? curItem : best), nonZero[0]);
  }, [chartData]);

  const handleRegenerate = async (report: ArchivedReport, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    setRegeneratingId(report.id);
    try {
      const res = await api.generateArchiveReport(report.periodType, report.year, report.month || undefined);
      await fetchArchive(true);
      if (selectedReport?.id === report.id && res?.report) {
        setSelectedReport(res.report);
      }
      setMessage({
        text: isAr ? 'تم تحديث التقرير وحفظه في الأرشيف بنجاح' : 'Rapport recalculé et sauvegardé dans l\'archive',
        type: 'success'
      });
    } catch (err: any) {
      setMessage({
        text: err?.message || (isAr ? 'فشل تحديث التقرير' : 'Échec de l\'actualisation du rapport'),
        type: 'error'
      });
    } finally {
      setRegeneratingId(null);
    }
  };

  const handleSaveNotes = async () => {
    if (!selectedReport) return;
    setSavingNotes(true);
    try {
      await api.updateArchiveReportNotes(selectedReport.id, notesDraft);
      setSelectedReport({ ...selectedReport, notes: notesDraft });
      await fetchArchive(true);
      setMessage({
        text: isAr ? 'تم حفظ الملاحظات في الأرشيف' : 'Notes enregistrées dans l\'archive',
        type: 'success'
      });
    } catch (err: any) {
      setMessage({
        text: err?.message || (isAr ? 'فشل حفظ الملاحظات' : 'Erreur lors de la sauvegarde des notes'),
        type: 'error'
      });
    } finally {
      setSavingNotes(false);
    }
  };

  const handleExportPDF = (report: ArchivedReport, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    generatePeriodArchiveReportPDF({
      report,
      periodLabel: getPeriodLabel(report),
      shopName: settings?.shopName || settings?.shop_name || 'AGRI BOUTABSSIL',
      currency: cur,
      language,
      canSeeProfits
    });
  };

  if (loading && !data) {
    return (
      <div className="min-h-[420px] flex flex-col items-center justify-center gap-4 bg-card rounded-3xl border border-border-subtle p-10">
        <div className="w-14 h-14 rounded-2xl bg-accent/10 flex items-center justify-center text-accent">
          <RefreshCw className="w-7 h-7 animate-spin" />
        </div>
        <div className="text-center">
          <p className="text-sm font-black text-text-main uppercase tracking-wider">
            {isAr ? 'جاري تجهيز أرشيف التقارير الشهرية والسنوية...' : 'Chargement des archives mensuelles & annuelles...'}
          </p>
          <p className="text-xs text-text-secondary mt-1">
            {isAr ? 'يتم أرشفة الأشهر والسنوات المكتملة تلقائياً' : 'Archivage automatique des périodes clôturées'}
          </p>
        </div>
      </div>
    );
  }

  if (error && !data) {
    return (
      <div className="min-h-[320px] flex flex-col items-center justify-center gap-4 bg-card rounded-3xl border border-rose-500/20 p-8 text-center">
        <AlertTriangle className="w-12 h-12 text-rose-500" />
        <p className="text-sm font-bold text-text-main">{error}</p>
        <button
          onClick={() => fetchArchive()}
          className="px-5 py-2.5 rounded-2xl bg-accent text-white text-xs font-black uppercase tracking-wider flex items-center gap-2"
        >
          <RefreshCw className="w-4 h-4" />
          {isAr ? 'إعادة المحاولة' : 'Réessayer'}
        </button>
      </div>
    );
  }

  const archivedCount = (data?.archivedMonthly?.length || 0) + (data?.archivedYearly?.length || 0);

  return (
    <div className="space-y-6 animate-in fade-in slide-in-from-bottom-3 duration-500">
      {/* ── ARCHIVE VAULT CONTROL BAR ── */}
      <div className="bg-gradient-to-br from-slate-900 via-slate-950 to-emerald-950 text-white p-5 sm:p-6 rounded-3xl border border-emerald-500/20 shadow-xl shadow-emerald-950/15 relative overflow-hidden">
        <div className="absolute -top-12 -right-12 w-48 h-48 bg-emerald-500/15 rounded-full blur-3xl pointer-events-none" />
        <div className="absolute -bottom-12 -left-12 w-40 h-40 bg-indigo-500/15 rounded-full blur-3xl pointer-events-none" />

        <div className="relative z-10 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="flex items-start sm:items-center gap-4">
            <div className="w-13 h-13 rounded-2xl bg-emerald-500/20 border border-emerald-400/30 flex items-center justify-center text-emerald-300 shrink-0 shadow-inner">
              <Archive className="w-6 h-6 stroke-[2.2]" />
            </div>
            <div>
              <div className="flex items-center gap-2.5 flex-wrap">
                <h2 className="text-lg sm:text-xl font-black tracking-tight text-white">
                  {isAr ? 'خزينة التقارير والأرشيف المالي' : 'Archive des Rapports Mensuels & Annuels'}
                </h2>
                <span className="px-2.5 py-0.5 rounded-full text-[10px] font-black uppercase tracking-wider bg-emerald-500/20 text-emerald-300 border border-emerald-400/30 font-mono">
                  {archivedCount} {isAr ? 'تقرير مؤرشف' : 'archivés'}
                </span>
              </div>
              <p className="text-xs text-slate-300/80 font-medium mt-1">
                {isAr
                  ? 'يتم حفظ تقرير كل شهر وكل سنة تلقائياً في قاعدة البيانات مع إمكانية المراجعة وتصدير PDF في أي وقت'
                  : 'Chaque mois et chaque année clôturés sont automatiquement archivés et conservés dans votre historique permanent'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2.5 flex-wrap">
            {/* Monthly vs Yearly Segmented Switch */}
            <div className="flex items-center bg-white/10 backdrop-blur-md p-1 rounded-2xl border border-white/15">
              <button
                onClick={() => setActiveTab('monthly')}
                className={cn(
                  'px-4 py-2 rounded-xl text-xs font-black uppercase tracking-wider flex items-center gap-2 transition-all',
                  activeTab === 'monthly'
                    ? 'bg-emerald-500 text-white shadow-md shadow-emerald-500/30'
                    : 'text-slate-300 hover:text-white'
                )}
              >
                <CalendarDays className="w-4 h-4" />
                <span>{isAr ? 'التقارير الشهرية' : 'Mensuels'}</span>
                <span className="px-1.5 py-0.5 rounded-md bg-black/20 text-[10px] font-mono">
                  {allMonthlyReports.length}
                </span>
              </button>
              <button
                onClick={() => setActiveTab('yearly')}
                className={cn(
                  'px-4 py-2 rounded-xl text-xs font-black uppercase tracking-wider flex items-center gap-2 transition-all',
                  activeTab === 'yearly'
                    ? 'bg-amber-500 text-slate-950 shadow-md shadow-amber-500/30'
                    : 'text-slate-300 hover:text-white'
                )}
              >
                <Award className="w-4 h-4" />
                <span>{isAr ? 'التقارير السنوية' : 'Annuels'}</span>
                <span className="px-1.5 py-0.5 rounded-md bg-black/15 text-[10px] font-mono">
                  {allYearlyReports.length}
                </span>
              </button>
            </div>

            <button
              onClick={() => fetchArchive(false)}
              disabled={loading}
              className="p-2.5 rounded-2xl bg-white/10 hover:bg-white/20 border border-white/15 text-white transition-all active:scale-95"
              title={isAr ? 'تحديث الأرشيف' : 'Actualiser l\'archive'}
            >
              <RefreshCw className={cn('w-4 h-4', loading && 'animate-spin')} />
            </button>
          </div>
        </div>

        {/* Year Filter Bar (when viewing Monthly reports) */}
        {activeTab === 'monthly' && data?.availableYears && data.availableYears.length > 0 && (
          <div className="relative z-10 mt-5 pt-4 border-t border-white/10 flex items-center justify-between gap-3 flex-wrap">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-[10px] font-black uppercase tracking-widest text-slate-400">
                {isAr ? 'تصفية حسب السنة:' : 'Filtrer par année :'}
              </span>
              {data.availableYears.map((yr) => (
                <button
                  key={yr}
                  onClick={() => setSelectedYear(yr)}
                  className={cn(
                    'px-3.5 py-1.5 rounded-xl text-xs font-black font-mono transition-all border',
                    selectedYear === yr
                      ? 'bg-white text-slate-950 border-white shadow-sm'
                      : 'bg-white/5 text-slate-200 border-white/15 hover:bg-white/15'
                  )}
                >
                  {yr}
                  {yr === data.now.year && (
                    <span className="ml-1.5 inline-block w-1.5 h-1.5 rounded-full bg-emerald-400 align-middle" />
                  )}
                </button>
              ))}
              {data.availableYears.length > 1 && (
                <button
                  onClick={() => setSelectedYear('all')}
                  className={cn(
                    'px-3.5 py-1.5 rounded-xl text-xs font-black transition-all border',
                    selectedYear === 'all'
                      ? 'bg-white text-slate-950 border-white shadow-sm'
                      : 'bg-white/5 text-slate-200 border-white/15 hover:bg-white/15'
                  )}
                >
                  {isAr ? 'كل السنوات' : 'Toutes'}
                </button>
              )}
            </div>

            {chartYearReport && (
              <button
                onClick={() => setSelectedReport(chartYearReport)}
                className="px-3.5 py-1.5 rounded-xl bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/30 text-amber-200 text-xs font-black flex items-center gap-2 transition-all"
              >
                <Sparkles className="w-3.5 h-3.5" />
                <span>
                  {isAr ? `عرض التقرير السنوي ${chartYear}` : `Voir Bilan Annuel ${chartYear}`}
                </span>
              </button>
            )}
          </div>
        )}
      </div>

      {/* ── MONTHLY TAB CONTENT ── */}
      {activeTab === 'monthly' && (
        <>
          {/* Annual 12-Month Performance Chart */}
          <div className="bg-card p-5 sm:p-6 rounded-3xl border border-border-subtle shadow-sm">
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 mb-5">
              <div>
                <h3 className="text-xs font-black uppercase tracking-widest text-text-main flex items-center gap-2">
                  <BarChart3 className="w-4 h-4 text-accent" />
                  {isAr
                    ? `الأداء الشهري لسنة ${chartYear} (المبيعات مقابل الأرباح)`
                    : `Performance Mensuelle ${chartYear} (Ventes vs Bénéfices)`}
                </h3>
                <p className="text-[11px] text-text-secondary font-medium mt-0.5">
                  {isAr
                    ? 'انقر على أي بطاقة شهر أدناه لفتح التقرير الكامل أو تصديره بصيغة PDF'
                    : 'Cliquez sur un mois ci-dessous pour consulter le rapport détaillé ou exporter le PDF'}
                </p>
              </div>

              <div className="flex items-center gap-2.5 flex-wrap">
                {chartYearReport && (
                  <div className="px-3.5 py-1.5 rounded-2xl bg-emerald-500/10 border border-emerald-500/20 text-xs font-black text-emerald-600 dark:text-emerald-400 font-mono">
                    {isAr ? 'مجموع السنة:' : 'Total :'} {formatNumber(chartYearReport.totalRevenue)} {cur}
                  </div>
                )}
                {canSeeProfits && chartYearReport && (
                  <div className="px-3.5 py-1.5 rounded-2xl bg-amber-500/10 border border-amber-500/20 text-xs font-black text-amber-600 dark:text-amber-400 font-mono">
                    {isAr ? 'الربح:' : 'Profit :'} {formatNumber(chartYearReport.netProfit)} {cur}
                  </div>
                )}
                {bestMonthOfChartYear && (
                  <div className="px-3 py-1.5 rounded-2xl bg-indigo-500/10 border border-indigo-500/20 text-[11px] font-black text-indigo-600 dark:text-indigo-400 flex items-center gap-1.5">
                    <Award className="w-3.5 h-3.5" />
                    <span>
                      {isAr ? 'أفضل شهر:' : 'Record :'} {getMonthName(bestMonthOfChartYear.month)}
                    </span>
                  </div>
                )}
              </div>
            </div>

            <div className="h-[260px] w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={chartData} margin={{ top: 8, right: 8, left: 0, bottom: 0 }} barGap={4}>
                  <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="var(--color-border-subtle)" />
                  <XAxis dataKey="name" axisLine={false} tickLine={false} tick={{ fontSize: 11, fill: '#64748b', fontWeight: 700 }} />
                  <YAxis axisLine={false} tickLine={false} tick={{ fontSize: 10, fill: '#64748b' }} tickFormatter={(v) => formatNumber(v)} width={70} />
                  <ReChartsTooltip
                    cursor={{ fill: 'rgba(16, 185, 129, 0.06)' }}
                    contentStyle={{
                      backgroundColor: 'var(--color-card)',
                      color: 'var(--color-text-main)',
                      borderRadius: '16px',
                      border: '1px solid var(--color-border-subtle)',
                      boxShadow: '0 10px 25px -5px rgb(0 0 0 / 0.15)',
                      fontSize: '12px',
                      fontWeight: 'bold'
                    }}
                    formatter={(value: number, name: string) => [
                      `${formatNumber(value)} ${cur}`,
                      name === 'profit'
                        ? (isAr ? 'الربح الصافي' : 'Bénéfice Net')
                        : (isAr ? 'رقم المعاملات' : 'Chiffre d\'Affaires')
                    ]}
                  />
                  <Legend
                    wrapperStyle={{ fontSize: '11px', fontWeight: 700, paddingTop: '8px' }}
                    formatter={(value) =>
                      value === 'profit'
                        ? (isAr ? 'الربح الصافي' : 'Bénéfice Net')
                        : (isAr ? 'رقم المعاملات' : 'Chiffre d\'Affaires')
                    }
                  />
                  <Bar dataKey="revenue" fill="#10b981" radius={[8, 8, 0, 0]} maxBarSize={28} />
                  {canSeeProfits && <Bar dataKey="profit" fill="#f59e0b" radius={[8, 8, 0, 0]} maxBarSize={28} />}
                </BarChart>
              </ResponsiveContainer>
            </div>
          </div>

          {/* Monthly Cards Grid */}
          {filteredMonthlyReports.length === 0 ? (
            <div className="bg-card rounded-3xl border border-border-subtle p-12 text-center">
              <Calendar className="w-12 h-12 mx-auto text-text-secondary/40 mb-3" />
              <p className="text-sm font-black text-text-main">
                {isAr ? 'لا توجد تقارير شهرية لهذه السنة بعد' : 'Aucun rapport mensuel disponible pour cette année'}
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-5">
              {filteredMonthlyReports.map((report) => {
                const isLive = report.status === 'live';
                const delta = getPreviousMonthDelta(report);
                return (
                  <motion.div
                    key={report.id}
                    layout
                    initial={{ opacity: 0, y: 12 }}
                    animate={{ opacity: 1, y: 0 }}
                    onClick={() => setSelectedReport(report)}
                    className={cn(
                      'bg-card p-5 rounded-3xl border transition-all cursor-pointer group flex flex-col justify-between relative overflow-hidden hover:-translate-y-1 hover:shadow-lg',
                      isLive
                        ? 'border-emerald-500/40 ring-1 ring-emerald-500/20 shadow-md shadow-emerald-500/5'
                        : 'border-border-subtle hover:border-accent/40 shadow-xs'
                    )}
                  >
                    {/* Header: Month Name + Status Badge */}
                    <div className="flex items-start justify-between gap-2 mb-4">
                      <div className="flex items-center gap-3">
                        <div className={cn(
                          'w-11 h-11 rounded-2xl flex flex-col items-center justify-center font-mono font-black shrink-0 border',
                          isLive
                            ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30'
                            : 'bg-bg-base text-text-main border-border-subtle'
                        )}>
                          <span className="text-xs leading-none">{String(report.month || 1).padStart(2, '0')}</span>
                          <span className="text-[9px] text-text-secondary leading-none mt-0.5">{report.year}</span>
                        </div>
                        <div>
                          <h4 className="text-base font-black text-text-main tracking-tight">
                            {getMonthName(report.month || 1)} {report.year}
                          </h4>
                          <div className="flex items-center gap-1.5 mt-0.5">
                            {isLive ? (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[9px] font-black uppercase tracking-wider bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border border-emerald-500/25">
                                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                                {isAr ? 'الشهر الجاري' : 'En cours'}
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[9px] font-black uppercase tracking-wider bg-slate-500/10 text-text-secondary border border-border-subtle">
                                <CheckCircle2 className="w-3 h-3 text-emerald-500" />
                                {isAr ? 'مؤرشف' : 'Archivé'}
                              </span>
                            )}
                            {report.notes?.trim() && (
                              <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full text-[9px] font-bold bg-amber-500/10 text-amber-600 dark:text-amber-400" title={report.notes}>
                                <StickyNote className="w-2.5 h-2.5" />
                              </span>
                            )}
                          </div>
                        </div>
                      </div>

                      {delta !== null && (
                        <span className={cn(
                          'inline-flex items-center gap-0.5 px-2 py-1 rounded-xl text-[10px] font-black font-mono shrink-0',
                          delta >= 0
                            ? 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
                            : 'bg-rose-500/10 text-rose-600 dark:text-rose-400'
                        )}>
                          {delta >= 0 ? <ArrowUpRight className="w-3 h-3" /> : <ArrowDownRight className="w-3 h-3" />}
                          {Math.abs(delta).toFixed(1)}%
                        </span>
                      )}
                    </div>

                    {/* Main Metrics */}
                    <div className="grid grid-cols-2 gap-3 mb-4">
                      <div className="p-3 rounded-2xl bg-bg-base/70 border border-border-subtle/60">
                        <div className="text-[10px] font-black uppercase tracking-wider text-text-secondary mb-1">
                          {isAr ? 'رقم المعاملات' : 'Chiffre d\'Affaires'}
                        </div>
                        <div dir="ltr" className="text-lg font-black text-text-main font-mono tracking-tight">
                          {formatNumber(report.totalRevenue)}
                          <span className="text-[10px] font-bold text-text-secondary ml-1">{cur}</span>
                        </div>
                      </div>

                      {canSeeProfits ? (
                        <div className="p-3 rounded-2xl bg-emerald-500/5 border border-emerald-500/15">
                          <div className="flex items-center justify-between mb-1">
                            <span className="text-[10px] font-black uppercase tracking-wider text-emerald-700 dark:text-emerald-400">
                              {isAr ? 'الربح الصافي' : 'Bénéfice Net'}
                            </span>
                            <span className="text-[9px] font-black font-mono px-1.5 py-0.5 rounded-md bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">
                              {Number(report.profitMargin || 0).toFixed(1)}%
                            </span>
                          </div>
                          <div dir="ltr" className="text-lg font-black text-emerald-600 dark:text-emerald-400 font-mono tracking-tight">
                            {formatNumber(report.netProfit)}
                            <span className="text-[10px] font-bold opacity-75 ml-1">{cur}</span>
                          </div>
                        </div>
                      ) : (
                        <div className="p-3 rounded-2xl bg-blue-500/5 border border-blue-500/15">
                          <div className="text-[10px] font-black uppercase tracking-wider text-blue-700 dark:text-blue-400 mb-1">
                            {isAr ? 'متوسط الفاتورة' : 'Panier Moyen'}
                          </div>
                          <div dir="ltr" className="text-lg font-black text-blue-600 dark:text-blue-400 font-mono tracking-tight">
                            {formatNumber(report.avgBasket)}
                            <span className="text-[10px] font-bold opacity-75 ml-1">{cur}</span>
                          </div>
                        </div>
                      )}
                    </div>

                    {/* Secondary Pills */}
                    <div className="flex items-center justify-between text-[11px] font-bold text-text-secondary mb-4 px-1">
                      <span className="flex items-center gap-1.5">
                        <ShoppingCart className="w-3.5 h-3.5 text-accent" />
                        {report.transactionsCount} {isAr ? 'فاتورة' : 'ventes'}
                      </span>
                      {report.totalReturns > 0 && (
                        <span className="text-amber-600 dark:text-amber-400 font-mono">
                          {isAr ? 'ردود:' : 'Ret:'} -{formatNumber(report.totalReturns)}
                        </span>
                      )}
                      {report.damagesLoss > 0 && (
                        <span className="text-rose-500 font-mono">
                          {isAr ? 'تلف:' : 'Av:'} -{formatNumber(report.damagesLoss)}
                        </span>
                      )}
                    </div>

                    {/* Footer Actions */}
                    <div className="flex items-center gap-2 pt-3 border-t border-border-subtle/70">
                      <button
                        onClick={(e) => { e.stopPropagation(); setSelectedReport(report); }}
                        className="flex-1 py-2 px-3 rounded-xl bg-bg-base hover:bg-accent hover:text-white border border-border-subtle hover:border-accent text-text-main text-xs font-black flex items-center justify-center gap-1.5 transition-all"
                      >
                        <Eye className="w-3.5 h-3.5" />
                        <span>{isAr ? 'عرض التقرير' : 'Consulter'}</span>
                      </button>
                      <button
                        onClick={(e) => handleExportPDF(report, e)}
                        className="py-2 px-3 rounded-xl bg-emerald-500/10 hover:bg-emerald-600 text-emerald-600 dark:text-emerald-400 hover:text-white border border-emerald-500/20 text-xs font-black flex items-center gap-1.5 transition-all"
                        title={isAr ? 'تحميل PDF' : 'Télécharger PDF'}
                      >
                        <Printer className="w-3.5 h-3.5" />
                        <span>PDF</span>
                      </button>
                    </div>
                  </motion.div>
                );
              })}
            </div>
          )}
        </>
      )}

      {/* ── YEARLY TAB CONTENT (BILANS ANNUELS) ── */}
      {activeTab === 'yearly' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {allYearlyReports.map((report) => {
            const isLive = report.status === 'live';
            const mb = report.monthlyBreakdown || [];
            const maxRev = Math.max(1, ...mb.map((m) => m.revenue));
            const bestM = mb.length > 0
              ? mb.reduce((best, curItem) => (curItem.revenue > best.revenue ? curItem : best), mb[0])
              : null;

            return (
              <motion.div
                key={report.id}
                layout
                initial={{ opacity: 0, y: 12 }}
                animate={{ opacity: 1, y: 0 }}
                onClick={() => setSelectedReport(report)}
                className={cn(
                  'rounded-[2rem] p-6 border transition-all cursor-pointer relative overflow-hidden group hover:-translate-y-1 hover:shadow-xl flex flex-col justify-between',
                  isLive
                    ? 'bg-gradient-to-br from-slate-900 via-slate-950 to-emerald-950 text-white border-emerald-500/30 shadow-xl'
                    : 'bg-card text-text-main border-border-subtle hover:border-amber-500/40 shadow-sm'
                )}
              >
                {isLive && (
                  <div className="absolute top-0 right-0 w-44 h-44 bg-emerald-500/10 rounded-full blur-3xl pointer-events-none" />
                )}

                {/* Top Header */}
                <div className="flex items-start justify-between gap-3 mb-5 relative z-10">
                  <div className="flex items-center gap-3.5">
                    <div className={cn(
                      'w-14 h-14 rounded-2xl flex items-center justify-center font-mono text-lg font-black border shadow-sm',
                      isLive
                        ? 'bg-emerald-500/20 text-emerald-300 border-emerald-400/30'
                        : 'bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/25'
                    )}>
                      {report.year}
                    </div>
                    <div>
                      <div className="flex items-center gap-2">
                        <h3 className={cn('text-xl font-black tracking-tight', isLive ? 'text-white' : 'text-text-main')}>
                          {isAr ? `التقرير السنوي ${report.year}` : `Bilan Annuel ${report.year}`}
                        </h3>
                      </div>
                      <div className="flex items-center gap-2 mt-1">
                        {isLive ? (
                          <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[10px] font-black uppercase bg-emerald-500/20 text-emerald-300 border border-emerald-400/30">
                            <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                            {isAr ? 'السنة الجارية (تحديث مباشر)' : 'Année en cours (Direct)'}
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-black uppercase bg-amber-500/15 text-amber-600 dark:text-amber-400 border border-amber-500/25">
                            <CheckCircle2 className="w-3 h-3" />
                            {isAr ? 'سنة مغلقة ومؤرشفة' : 'Exercice Clôturé & Archivé'}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  {bestM && bestM.revenue > 0 && (
                    <div className={cn(
                      'px-3 py-1.5 rounded-2xl text-[10px] font-black text-right border shrink-0',
                      isLive
                        ? 'bg-white/10 border-white/15 text-amber-300'
                        : 'bg-amber-500/10 border-amber-500/20 text-amber-700 dark:text-amber-400'
                    )}>
                      <div className="uppercase tracking-wider opacity-80">{isAr ? 'أفضل شهر' : 'Meilleur mois'}</div>
                      <div className="text-xs font-black">{getMonthName(bestM.month)}</div>
                    </div>
                  )}
                </div>

                {/* Big KPI Grid */}
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 mb-5 relative z-10">
                  <div className={cn('p-3.5 rounded-2xl border', isLive ? 'bg-white/5 border-white/10' : 'bg-bg-base/70 border-border-subtle')}>
                    <div className={cn('text-[10px] font-black uppercase tracking-wider mb-1', isLive ? 'text-slate-300' : 'text-text-secondary')}>
                      {isAr ? 'مجموع المبيعات' : 'CA Annuel Net'}
                    </div>
                    <div dir="ltr" className={cn('text-lg sm:text-xl font-black font-mono', isLive ? 'text-white' : 'text-text-main')}>
                      {formatNumber(report.totalRevenue)}
                      <span className="text-[10px] opacity-70 ml-1">{cur}</span>
                    </div>
                  </div>

                  {canSeeProfits && (
                    <div className={cn('p-3.5 rounded-2xl border', isLive ? 'bg-emerald-500/15 border-emerald-400/25' : 'bg-emerald-500/5 border-emerald-500/20')}>
                      <div className={cn('text-[10px] font-black uppercase tracking-wider mb-1', isLive ? 'text-emerald-300' : 'text-emerald-700 dark:text-emerald-400')}>
                        {isAr ? 'الربح السنوي' : 'Bénéfice Net'}
                      </div>
                      <div dir="ltr" className={cn('text-lg sm:text-xl font-black font-mono', isLive ? 'text-emerald-300' : 'text-emerald-600 dark:text-emerald-400')}>
                        {formatNumber(report.netProfit)}
                        <span className="text-[10px] opacity-70 ml-1">{cur}</span>
                      </div>
                    </div>
                  )}

                  <div className={cn('p-3.5 rounded-2xl border col-span-2 sm:col-span-1', isLive ? 'bg-white/5 border-white/10' : 'bg-bg-base/70 border-border-subtle')}>
                    <div className={cn('text-[10px] font-black uppercase tracking-wider mb-1', isLive ? 'text-slate-300' : 'text-text-secondary')}>
                      {isAr ? 'الفواتير / الهامش' : 'Ventes / Marge'}
                    </div>
                    <div className={cn('text-base sm:text-lg font-black font-mono', isLive ? 'text-white' : 'text-text-main')}>
                      {report.transactionsCount}
                      {canSeeProfits && (
                        <span className="text-xs text-emerald-400 ml-2">({Number(report.profitMargin || 0).toFixed(1)}%)</span>
                      )}
                    </div>
                  </div>
                </div>

                {/* Mini 12-Month Bar Sparkline */}
                {mb.length > 0 && (
                  <div className={cn('p-3.5 rounded-2xl border mb-5 relative z-10', isLive ? 'bg-black/25 border-white/10' : 'bg-bg-base/50 border-border-subtle/70')}>
                    <div className={cn('text-[10px] font-black uppercase tracking-wider mb-2.5 flex items-center justify-between', isLive ? 'text-slate-300' : 'text-text-secondary')}>
                      <span>{isAr ? 'توزيع الـ 12 شهراً' : 'Répartition sur 12 mois'}</span>
                      <span className="font-mono">{isAr ? 'يناير → دجنبر' : 'Jan → Déc'}</span>
                    </div>
                    <div className="grid grid-cols-12 gap-1.5 items-end h-16">
                      {mb.map((m) => {
                        const pct = Math.max(6, Math.round((m.revenue / maxRev) * 100));
                        const hasVal = m.revenue > 0;
                        return (
                          <div key={m.month} className="flex flex-col items-center gap-1 h-full justify-end" title={`${getMonthName(m.month)}: ${formatNumber(m.revenue)} ${cur}`}>
                            <div
                              style={{ height: `${hasVal ? pct : 6}%` }}
                              className={cn(
                                'w-full rounded-t-md transition-all',
                                hasVal
                                  ? (isLive ? 'bg-emerald-400/90 group-hover:bg-emerald-300' : 'bg-emerald-500/85')
                                  : (isLive ? 'bg-white/10' : 'bg-border-subtle')
                              )}
                            />
                            <span className={cn('text-[8px] font-mono font-bold', isLive ? 'text-slate-400' : 'text-text-secondary')}>
                              {m.month}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Footer Actions */}
                <div className="flex items-center gap-2.5 relative z-10">
                  <button
                    onClick={(e) => { e.stopPropagation(); setSelectedReport(report); }}
                    className={cn(
                      'flex-1 py-2.5 px-4 rounded-2xl text-xs font-black uppercase tracking-wider flex items-center justify-center gap-2 transition-all',
                      isLive
                        ? 'bg-emerald-500 hover:bg-emerald-400 text-slate-950 shadow-md shadow-emerald-500/20'
                        : 'bg-accent hover:bg-accent/90 text-white shadow-sm'
                    )}
                  >
                    <Eye className="w-4 h-4" />
                    <span>{isAr ? 'فتح التقرير السنوي الكامل' : 'Ouvrir le Bilan Complet'}</span>
                  </button>
                  <button
                    onClick={(e) => handleExportPDF(report, e)}
                    className={cn(
                      'py-2.5 px-4 rounded-2xl text-xs font-black uppercase tracking-wider flex items-center gap-2 border transition-all',
                      isLive
                        ? 'bg-white/10 hover:bg-white/20 text-white border-white/15'
                        : 'bg-bg-base hover:bg-emerald-600 hover:text-white text-text-main border-border-subtle'
                    )}
                  >
                    <Printer className="w-4 h-4" />
                    <span>PDF</span>
                  </button>
                </div>
              </motion.div>
            );
          })}
        </div>
      )}

      {/* ── DETAILED REPORT MODAL ── */}
      <AnimatePresence>
        {selectedReport && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={() => setSelectedReport(null)}
            className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-3 sm:p-5 overflow-y-auto"
          >
            <motion.div
              initial={{ opacity: 0, scale: 0.96, y: 16 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.96, y: 16 }}
              onClick={(e) => e.stopPropagation()}
              className="bg-card border border-border-subtle rounded-[2rem] shadow-2xl w-full max-w-5xl max-h-[90vh] flex flex-col overflow-hidden"
            >
              {/* Modal Header */}
              <div className={cn(
                'p-5 sm:p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-border-subtle',
                selectedReport.periodType === 'yearly'
                  ? 'bg-gradient-to-r from-slate-900 via-slate-950 to-emerald-950 text-white'
                  : 'bg-bg-base/70 text-text-main'
              )}>
                <div className="flex items-center gap-3.5">
                  <div className={cn(
                    'w-12 h-12 rounded-2xl flex items-center justify-center shrink-0',
                    selectedReport.periodType === 'yearly'
                      ? 'bg-amber-500/20 text-amber-300 border border-amber-400/30'
                      : 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border border-emerald-500/25'
                  )}>
                    {selectedReport.periodType === 'yearly' ? <Award className="w-6 h-6" /> : <CalendarDays className="w-6 h-6" />}
                  </div>
                  <div>
                    <div className="flex items-center gap-2 flex-wrap">
                      <h3 className="text-lg sm:text-xl font-black tracking-tight">
                        {selectedReport.periodType === 'yearly'
                          ? (isAr ? `التقرير السنوي المفصل — ${selectedReport.year}` : `Bilan Annuel Détaillé — ${selectedReport.year}`)
                          : (isAr ? `التقرير الشهري — ${getPeriodLabel(selectedReport)}` : `Rapport Mensuel — ${getPeriodLabel(selectedReport)}`)}
                      </h3>
                      <span className={cn(
                        'px-2.5 py-0.5 rounded-full text-[10px] font-black uppercase',
                        selectedReport.status === 'live'
                          ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-400/30'
                          : 'bg-indigo-500/15 text-indigo-500 dark:text-indigo-300 border border-indigo-500/25'
                      )}>
                        {selectedReport.status === 'live'
                          ? (isAr ? 'جاري الآن' : 'En cours')
                          : (isAr ? 'مؤرشف رسمياً' : 'Archivé')}
                      </span>
                    </div>
                    <p className={cn('text-xs mt-0.5', selectedReport.periodType === 'yearly' ? 'text-slate-300' : 'text-text-secondary')}>
                      {settings?.shopName || settings?.shop_name || 'AGRI BOUTABSSIL'} • {selectedReport.transactionsCount} {isAr ? 'فاتورة' : 'ventes'}
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-2 flex-wrap">
                  <button
                    onClick={() => handleRegenerate(selectedReport)}
                    disabled={regeneratingId === selectedReport.id}
                    className={cn(
                      'px-3.5 py-2 rounded-xl text-xs font-black flex items-center gap-1.5 border transition-all',
                      selectedReport.periodType === 'yearly'
                        ? 'bg-white/10 hover:bg-white/20 text-white border-white/15'
                        : 'bg-card hover:border-accent text-text-main border-border-subtle'
                    )}
                    title={isAr ? 'إعادة الحساب وتحديث الأرشيف' : 'Recalculer et mettre à jour l\'archive'}
                  >
                    <RotateCcw className={cn('w-3.5 h-3.5', regeneratingId === selectedReport.id && 'animate-spin')} />
                    <span>{isAr ? 'تحديث' : 'Recalculer'}</span>
                  </button>

                  <button
                    onClick={() => handleExportPDF(selectedReport)}
                    className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-black flex items-center gap-1.5 shadow-md shadow-emerald-600/20 transition-all"
                  >
                    <Printer className="w-3.5 h-3.5" />
                    <span>{isAr ? 'تصدير PDF' : 'Exporter PDF'}</span>
                  </button>

                  <button
                    onClick={() => setSelectedReport(null)}
                    className={cn(
                      'p-2 rounded-xl transition-all',
                      selectedReport.periodType === 'yearly'
                        ? 'bg-white/10 hover:bg-white/20 text-white'
                        : 'bg-card hover:bg-rose-500/10 text-text-secondary hover:text-rose-500 border border-border-subtle'
                    )}
                  >
                    <X className="w-5 h-5" />
                  </button>
                </div>
              </div>

              {/* Modal Body */}
              <div className="flex-1 overflow-y-auto p-5 sm:p-6 space-y-6">
                {/* 1. Primary 4 KPI Cards */}
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                  <div className="p-4 rounded-2xl bg-bg-base/70 border border-border-subtle">
                    <div className="text-[10px] font-black uppercase tracking-wider text-text-secondary flex items-center justify-between mb-1.5">
                      <span>{isAr ? 'رقم المعاملات الصافي' : 'Chiffre d\'Affaires Net'}</span>
                      <DollarSign className="w-4 h-4 text-accent" />
                    </div>
                    <div dir="ltr" className="text-2xl font-black font-mono text-text-main">
                      {formatNumber(selectedReport.totalRevenue)} <span className="text-xs text-text-secondary">{cur}</span>
                    </div>
                    <div className="text-[10px] text-text-secondary font-semibold mt-1">
                      {isAr ? `الخام: ${formatNumber(selectedReport.grossSales)}` : `Brut : ${formatNumber(selectedReport.grossSales)} ${cur}`}
                    </div>
                  </div>

                  {canSeeProfits && (
                    <div className="p-4 rounded-2xl bg-emerald-500/10 border border-emerald-500/25">
                      <div className="text-[10px] font-black uppercase tracking-wider text-emerald-700 dark:text-emerald-400 flex items-center justify-between mb-1.5">
                        <span>{isAr ? 'الربح الصافي المحقق' : 'Bénéfice Net Réalisé'}</span>
                        <TrendingUp className="w-4 h-4 text-emerald-500" />
                      </div>
                      <div dir="ltr" className="text-2xl font-black font-mono text-emerald-600 dark:text-emerald-400">
                        {formatNumber(selectedReport.netProfit)} <span className="text-xs opacity-75">{cur}</span>
                      </div>
                      <div className="text-[10px] font-black text-emerald-700 dark:text-emerald-300 mt-1">
                        {isAr ? `هامش الربح: ${Number(selectedReport.profitMargin || 0).toFixed(1)}%` : `Marge nette : ${Number(selectedReport.profitMargin || 0).toFixed(1)}%`}
                      </div>
                    </div>
                  )}

                  <div className="p-4 rounded-2xl bg-blue-500/5 border border-blue-500/20">
                    <div className="text-[10px] font-black uppercase tracking-wider text-blue-700 dark:text-blue-400 flex items-center justify-between mb-1.5">
                      <span>{isAr ? 'السيولة الصافية (الصندوق)' : 'Trésorerie Nette'}</span>
                      <Wallet className="w-4 h-4 text-blue-500" />
                    </div>
                    <div dir="ltr" className={cn(
                      'text-2xl font-black font-mono',
                      selectedReport.netCashFlow >= 0 ? 'text-blue-600 dark:text-blue-400' : 'text-rose-600 dark:text-rose-400'
                    )}>
                      {selectedReport.netCashFlow >= 0 ? `+${formatNumber(selectedReport.netCashFlow)}` : formatNumber(selectedReport.netCashFlow)} <span className="text-xs opacity-75">{cur}</span>
                    </div>
                    <div className="text-[10px] text-text-secondary font-semibold mt-1">
                      {isAr ? 'تدفق السيولة النقدية' : 'Flux de caisse de la période'}
                    </div>
                  </div>

                  <div className="p-4 rounded-2xl bg-bg-base/70 border border-border-subtle">
                    <div className="text-[10px] font-black uppercase tracking-wider text-text-secondary flex items-center justify-between mb-1.5">
                      <span>{isAr ? 'الفواتير ومتوسط السلة' : 'Ventes & Panier Moyen'}</span>
                      <ShoppingCart className="w-4 h-4 text-indigo-500" />
                    </div>
                    <div dir="ltr" className="text-2xl font-black font-mono text-text-main">
                      {selectedReport.transactionsCount}
                      <span className="text-xs text-text-secondary font-sans ml-1.5">{isAr ? 'فاتورة' : 'ventes'}</span>
                    </div>
                    <div className="text-[10px] text-text-secondary font-semibold mt-1">
                      {isAr ? `متوسط: ${formatNumber(selectedReport.avgBasket)} ${cur}` : `Panier moyen : ${formatNumber(selectedReport.avgBasket)} ${cur}`}
                    </div>
                  </div>
                </div>

                {/* 2. Payment Methods & Cash Flow Details */}
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
                  {/* Payment Methods Sales & Profit */}
                  <div className="p-5 rounded-3xl bg-bg-base/50 border border-border-subtle space-y-3">
                    <h4 className="text-xs font-black uppercase tracking-widest text-text-main flex items-center gap-2">
                      <Layers className="w-4 h-4 text-accent" />
                      {isAr ? 'توزيع المبيعات حسب طريقة الأداء' : 'Répartition par Mode de Paiement'}
                    </h4>
                    <div className="grid grid-cols-2 gap-2.5">
                      <div className="p-3 rounded-2xl bg-emerald-50/70 dark:bg-emerald-950/30 border border-emerald-200/60 dark:border-emerald-900/40">
                        <div className="text-[10px] font-black uppercase text-emerald-700 dark:text-emerald-400">{t.cash}</div>
                        <div dir="ltr" className="text-base font-black font-mono text-emerald-700 dark:text-emerald-300 mt-0.5">
                          {formatNumber(selectedReport.cashSales)} {cur}
                        </div>
                        {canSeeProfits && (
                          <div className="text-[10px] font-bold text-emerald-600/80 dark:text-emerald-400/80 font-mono">
                            {isAr ? 'ربح:' : 'Profit:'} {formatNumber(selectedReport.profitBreakdown?.cash || 0)}
                          </div>
                        )}
                      </div>

                      <div className="p-3 rounded-2xl bg-blue-50/70 dark:bg-blue-950/30 border border-blue-200/60 dark:border-blue-900/40">
                        <div className="text-[10px] font-black uppercase text-blue-700 dark:text-blue-400">{t.card}</div>
                        <div dir="ltr" className="text-base font-black font-mono text-blue-700 dark:text-blue-300 mt-0.5">
                          {formatNumber(selectedReport.cardSales)} {cur}
                        </div>
                        {canSeeProfits && (
                          <div className="text-[10px] font-bold text-blue-600/80 dark:text-blue-400/80 font-mono">
                            {isAr ? 'ربح:' : 'Profit:'} {formatNumber(selectedReport.profitBreakdown?.card || 0)}
                          </div>
                        )}
                      </div>

                      <div className="p-3 rounded-2xl bg-amber-50/70 dark:bg-amber-950/30 border border-amber-200/60 dark:border-amber-900/40">
                        <div className="text-[10px] font-black uppercase text-amber-700 dark:text-amber-400">{(t as any).check || 'Chèque'}</div>
                        <div dir="ltr" className="text-base font-black font-mono text-amber-700 dark:text-amber-300 mt-0.5">
                          {formatNumber(selectedReport.checkSales)} {cur}
                        </div>
                        {canSeeProfits && (
                          <div className="text-[10px] font-bold text-amber-600/80 dark:text-amber-400/80 font-mono">
                            {isAr ? 'ربح:' : 'Profit:'} {formatNumber(selectedReport.profitBreakdown?.check || 0)}
                          </div>
                        )}
                      </div>

                      <div className="p-3 rounded-2xl bg-rose-50/70 dark:bg-rose-950/30 border border-rose-200/60 dark:border-rose-900/40">
                        <div className="text-[10px] font-black uppercase text-rose-700 dark:text-rose-400">{t.debt}</div>
                        <div dir="ltr" className="text-base font-black font-mono text-rose-700 dark:text-rose-300 mt-0.5">
                          {formatNumber(selectedReport.debtSales)} {cur}
                        </div>
                        {canSeeProfits && (
                          <div className="text-[10px] font-bold text-rose-600/80 dark:text-rose-400/80 font-mono">
                            {isAr ? 'ربح:' : 'Profit:'} {formatNumber(selectedReport.profitBreakdown?.debt || 0)}
                          </div>
                        )}
                      </div>
                    </div>

                    {selectedReport.totalDiscount > 0 && (
                      <div className="flex items-center justify-between px-3.5 py-2 rounded-xl bg-indigo-500/10 border border-indigo-500/20 text-xs font-black text-indigo-600 dark:text-indigo-400">
                        <span className="flex items-center gap-1.5">
                          <Tag className="w-3.5 h-3.5" />
                          {isAr ? 'مجموع التخفيضات (Remises)' : 'Total Remises Accordées'}
                        </span>
                        <span dir="ltr" className="font-mono">{formatNumber(selectedReport.totalDiscount)} {cur}</span>
                      </div>
                    )}
                  </div>

                  {/* Cash Flows, Returns & Damages */}
                  <div className="p-5 rounded-3xl bg-bg-base/50 border border-border-subtle space-y-2.5">
                    <h4 className="text-xs font-black uppercase tracking-widest text-text-main flex items-center gap-2 mb-3">
                      <FileText className="w-4 h-4 text-accent" />
                      {isAr ? 'التدفقات المالية، المرتجعات والخسائر' : 'Flux Financiers, Retours & Pertes'}
                    </h4>
                    <div className="flex items-center justify-between p-2.5 rounded-xl bg-card border border-border-subtle/60 text-xs font-bold">
                      <span className="text-text-secondary">{isAr ? 'تحصيل ديون الزبائن' : 'Règlements Clients Encaissés'}</span>
                      <span dir="ltr" className="font-mono font-black text-emerald-600 dark:text-emerald-400">
                        +{formatNumber(selectedReport.customerPayments)} {cur}
                      </span>
                    </div>
                    <div className="flex items-center justify-between p-2.5 rounded-xl bg-card border border-border-subtle/60 text-xs font-bold">
                      <span className="text-text-secondary">{isAr ? 'أداءات الموردين (نقداً)' : 'Paiements Fournisseurs (Espèces)'}</span>
                      <span dir="ltr" className="font-mono font-black text-rose-600 dark:text-rose-400">
                        -{formatNumber(selectedReport.supplierPayments)} {cur}
                      </span>
                    </div>
                    <div className="flex items-center justify-between p-2.5 rounded-xl bg-card border border-border-subtle/60 text-xs font-bold">
                      <span className="text-text-secondary">
                        {isAr ? `مرتجعات الزبائن (${selectedReport.returnsCount})` : `Retours Clients (${selectedReport.returnsCount})`}
                      </span>
                      <span dir="ltr" className="font-mono font-black text-amber-600 dark:text-amber-400">
                        -{formatNumber(selectedReport.totalReturns)} {cur}
                      </span>
                    </div>
                    <div className="flex items-center justify-between p-2.5 rounded-xl bg-card border border-border-subtle/60 text-xs font-bold">
                      <span className="text-text-secondary">
                        {isAr ? `خسائر التلف والضياع (${selectedReport.damagesCount})` : `Pertes & Avaries (${selectedReport.damagesCount})`}
                      </span>
                      <span dir="ltr" className="font-mono font-black text-rose-600 dark:text-rose-400">
                        -{formatNumber(selectedReport.damagesLoss)} {cur}
                      </span>
                    </div>
                  </div>
                </div>

                {/* 3. Month-by-Month Breakdown Table (For Yearly Reports) */}
                {selectedReport.periodType === 'yearly' && selectedReport.monthlyBreakdown && selectedReport.monthlyBreakdown.length > 0 && (
                  <div className="p-5 rounded-3xl bg-bg-base/50 border border-border-subtle space-y-4">
                    <h4 className="text-xs font-black uppercase tracking-widest text-text-main flex items-center gap-2">
                      <Calendar className="w-4 h-4 text-accent" />
                      {isAr ? `تفصيل الأشهر الـ 12 لسنة ${selectedReport.year}` : `Détail des 12 Mois — ${selectedReport.year}`}
                    </h4>
                    <div className="overflow-x-auto">
                      <table className="w-full text-xs">
                        <thead>
                          <tr className="border-b border-border-subtle text-text-secondary uppercase text-[10px] font-black">
                            <th className="py-2.5 px-3 text-left">{isAr ? 'الشهر' : 'Mois'}</th>
                            <th className="py-2.5 px-3 text-center">{isAr ? 'الفواتير' : 'Ventes'}</th>
                            <th className="py-2.5 px-3 text-right">{isAr ? 'رقم المعاملات' : 'CA Net'}</th>
                            {canSeeProfits && <th className="py-2.5 px-3 text-right">{isAr ? 'الربح الصافي' : 'Bénéfice Net'}</th>}
                            <th className="py-2.5 px-3 text-right">{isAr ? 'المرتجعات' : 'Retours'}</th>
                            <th className="py-2.5 px-3 text-right">{isAr ? 'التلف' : 'Avaries'}</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-border-subtle/50">
                          {selectedReport.monthlyBreakdown.map((m) => {
                            const monthReport = monthlyByKey.get(`${selectedReport.year}-${String(m.month).padStart(2, '0')}`);
                            return (
                              <tr
                                key={m.month}
                                onClick={() => monthReport && setSelectedReport(monthReport)}
                                className={cn(
                                  'transition-colors',
                                  monthReport ? 'hover:bg-accent/5 cursor-pointer' : 'opacity-60'
                                )}
                              >
                                <td className="py-2.5 px-3 font-black text-text-main flex items-center gap-2">
                                  <span>{getMonthName(m.month)}</span>
                                  {monthReport && <Eye className="w-3 h-3 text-accent opacity-60" />}
                                </td>
                                <td className="py-2.5 px-3 text-center font-mono font-bold text-text-secondary">{m.transactions}</td>
                                <td dir="ltr" className="py-2.5 px-3 text-right font-mono font-black text-text-main">
                                  {formatNumber(m.revenue)} {cur}
                                </td>
                                {canSeeProfits && (
                                  <td dir="ltr" className="py-2.5 px-3 text-right font-mono font-black text-emerald-600 dark:text-emerald-400">
                                    {formatNumber(m.profit)} {cur}
                                  </td>
                                )}
                                <td dir="ltr" className="py-2.5 px-3 text-right font-mono text-amber-600 dark:text-amber-400">
                                  {m.returns > 0 ? `-${formatNumber(m.returns)}` : '—'}
                                </td>
                                <td dir="ltr" className="py-2.5 px-3 text-right font-mono text-rose-500">
                                  {m.damages > 0 ? `-${formatNumber(m.damages)}` : '—'}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                {/* 4. Top Products & Top Customers */}
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
                  <div className="p-5 rounded-3xl bg-bg-base/50 border border-border-subtle">
                    <h4 className="text-xs font-black uppercase tracking-widest text-text-main flex items-center gap-2 mb-4">
                      <ShoppingCart className="w-4 h-4 text-emerald-500" />
                      {isAr ? 'أكثر المنتجات مبيعاً في هذه الفترة' : 'Top Produits de la Période'}
                    </h4>
                    {selectedReport.topProducts.length === 0 ? (
                      <p className="text-xs text-text-secondary text-center py-6">
                        {isAr ? 'لا توجد مبيعات في هذه الفترة' : 'Aucune vente sur cette période'}
                      </p>
                    ) : (
                      <div className="space-y-2 max-h-[260px] overflow-y-auto pr-1">
                        {selectedReport.topProducts.map((p, idx) => (
                          <div key={`${p.id}-${idx}`} className="flex items-center justify-between p-2.5 rounded-xl bg-card border border-border-subtle/60">
                            <div className="flex items-center gap-2.5 min-w-0">
                              <span className="w-7 h-7 rounded-lg bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 font-black text-xs flex items-center justify-center shrink-0">
                                #{idx + 1}
                              </span>
                              <div className="min-w-0">
                                <div className="text-xs font-bold text-text-main truncate" dir="auto">{p.name}</div>
                                <div className="text-[10px] text-text-secondary font-mono">
                                  {formatNumber(p.qty)} {isAr ? 'وحدة' : 'u.'}
                                  {canSeeProfits && ` • ${isAr ? 'ربح' : 'Profit'}: ${formatNumber(p.profit)} ${cur}`}
                                </div>
                              </div>
                            </div>
                            <div dir="ltr" className="text-xs font-black font-mono text-emerald-600 dark:text-emerald-400 shrink-0 ml-2">
                              {formatNumber(p.totalRevenue)} {cur}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="p-5 rounded-3xl bg-bg-base/50 border border-border-subtle">
                    <h4 className="text-xs font-black uppercase tracking-widest text-text-main flex items-center gap-2 mb-4">
                      <Users className="w-4 h-4 text-indigo-500" />
                      {isAr ? 'أفضل الزبائن في هذه الفترة' : 'Meilleurs Clients de la Période'}
                    </h4>
                    {selectedReport.topCustomers.length === 0 ? (
                      <p className="text-xs text-text-secondary text-center py-6">
                        {isAr ? 'لا توجد مبيعات مسجلة لزبائن في هذه الفترة' : 'Aucun client enregistré sur cette période'}
                      </p>
                    ) : (
                      <div className="space-y-2 max-h-[260px] overflow-y-auto pr-1">
                        {selectedReport.topCustomers.map((c, idx) => (
                          <div key={`${c.id}-${idx}`} className="flex items-center justify-between p-2.5 rounded-xl bg-card border border-border-subtle/60">
                            <div className="flex items-center gap-2.5 min-w-0">
                              <span className="w-7 h-7 rounded-lg bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 font-black text-xs flex items-center justify-center shrink-0">
                                #{idx + 1}
                              </span>
                              <div className="min-w-0">
                                <div className="text-xs font-bold text-text-main truncate" dir="auto">{c.name}</div>
                                <div className="text-[10px] text-text-secondary font-mono">
                                  {c.transactionsCount} {isAr ? 'فاتورة' : 'factures'}
                                </div>
                              </div>
                            </div>
                            <div dir="ltr" className="text-xs font-black font-mono text-indigo-600 dark:text-indigo-400 shrink-0 ml-2">
                              {formatNumber(c.totalSpent)} {cur}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>

                {/* 5. Archive Notes */}
                <div className="p-5 rounded-3xl bg-amber-500/5 border border-amber-500/20 space-y-3">
                  <div className="flex items-center justify-between">
                    <h4 className="text-xs font-black uppercase tracking-widest text-amber-700 dark:text-amber-400 flex items-center gap-2">
                      <StickyNote className="w-4 h-4" />
                      {isAr ? 'ملاحظات الأرشيف (تحفظ بشكل دائم)' : 'Notes & Observations d\'Archive (Conservées en permanence)'}
                    </h4>
                    <button
                      onClick={handleSaveNotes}
                      disabled={savingNotes || notesDraft === (selectedReport.notes || '')}
                      className="px-3.5 py-1.5 rounded-xl bg-amber-500 hover:bg-amber-600 disabled:opacity-40 text-white text-xs font-black flex items-center gap-1.5 transition-all"
                    >
                      <Save className="w-3.5 h-3.5" />
                      <span>{savingNotes ? (isAr ? 'جاري الحفظ...' : 'Enregistrement...') : (isAr ? 'حفظ الملاحظة' : 'Enregistrer')}</span>
                    </button>
                  </div>
                  <textarea
                    value={notesDraft}
                    onChange={(e) => setNotesDraft(e.target.value)}
                    rows={2}
                    placeholder={
                      isAr
                        ? 'أضف ملاحظة حول هذا الشهر أو السنة (مثلاً: موسم الحصاد، مصاريف إضافية، سلع جديدة)...'
                        : 'Ajoutez une observation pour cette période (ex: saison agricole, événement particulier, objectifs)...'
                    }
                    className="w-full rounded-2xl bg-card border border-border-subtle p-3 text-xs font-medium text-text-main placeholder:text-text-secondary/60 focus:outline-none focus:border-amber-500 transition-all resize-none"
                  />
                </div>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
