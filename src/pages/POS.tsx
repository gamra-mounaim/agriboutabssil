import React, { useState, useMemo, useEffect, useRef } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import * as LucideIcons from 'lucide-react';
import { formatNumber, cn } from '../utils';
import { Product, Category, Customer, Sale, SaleItem, Supplier, UserProfile, Payment, ActivityLog, CheckDoc, Notification, TransactionRecord, moroccanBanks } from '../types';
import { Language, translations } from '../translations';
import { useStore, useAuthStore } from '../store/useStore';
import { api } from '../services/apiService';
import { 
  generateInvoicePDF, 
  generateStatementPDF, 
  generateGlobalCustomerReportPDF,
  generateHistoryReportPDF,
  generateTransactionReceiptPDF,
  generateStockReportPDF
} from '../services/invoiceService';
import { AreaChart, Area, XAxis, YAxis, CartesianGrid, Tooltip as ReChartsTooltip, ResponsiveContainer, PieChart, Pie, Cell, Legend } from 'recharts';

// Destructure common icons to avoid TS errors
const { Search, Archive, Flame, ArrowUpDown, ArrowRightLeft, Hash, User, CalendarClock, FolderOpen, Eye, CheckCircle, Sparkles, UserCog, Store, ChevronRight, ShieldAlert, Cloud, Plus, Edit2, Trash2, CheckCircle2, XCircle, AlertTriangle, Printer, FileText, ChevronDown, ChevronUp, Image: ImageIcon, Camera, RefreshCw, X, ShoppingCart, DollarSign, ArrowUpRight, ArrowDownRight, Package, Users, Wallet, TrendingUp, Calendar, Activity, CreditCard, LayoutGrid, Download, ShieldCheck, AlertCircle, Save, Undo, History, UserPlus, Lock, Key, LogOut, Settings: SettingsIcon, MapPin, Phone, Mail, Link, Globe } = LucideIcons;

export default function POS() {
  const { products, categories, customers, settings, draftSales, fetchData: onRefresh, setMessage } = useStore();
  const { language, user } = useAuthStore();
  const canViewCostPrice = user?.role === 'admin' || user?.id === 'admin' || user?.username?.toLowerCase() === 'gamra' || Boolean(user?.permissions?.viewCostPrice);

  const t = translations[language];
  const [cart, setCart] = useState<SaleItem[]>([]);
  const [search, setSearch] = useState('');
  const [minPrice, setMinPrice] = useState<string>('');
  const [maxPrice, setMaxPrice] = useState<string>('');
  const [minQty, setMinQty] = useState<string>('');
  const [selectedCustomerId, setSelectedCustomerId] = useState<string>('');
  const [selectedCategoryId, setSelectedCategoryId] = useState<string>('');
  const [categorySearch, setCategorySearch] = useState<string>('');
  const [stockStatusFilter, setStockStatusFilter] = useState<'all' | 'inStock' | 'lowStock' | 'outOfStock'>('all');
  const [sortBy, setSortBy] = useState<'mostSold' | 'name' | 'priceAsc' | 'priceDesc' | 'stock'>('mostSold');
  const [discount, setDiscount] = useState<string>('0');
  const [paymentMethod, setPaymentMethod] = useState<'cash' | 'card' | 'debt' | 'check' | 'mixte'>('cash');
  const [mixteCash, setMixteCash] = useState<string>('');
  const [mixteCheck, setMixteCheck] = useState<string>('');
  const [showLossModal, setShowLossModal] = useState<boolean>(false);
  const [checkNumber, setCheckNumber] = useState('');
  const [checkOwner, setCheckOwner] = useState('');
  const [checkBank, setCheckBank] = useState('');
  const [checkDueDate, setCheckDueDate] = useState('');
  const [checkAmount, setCheckAmount] = useState('');
  const [customerName, setCustomerName] = useState('');
  const [receivedAmount, setReceivedAmount] = useState<string>('');
  const [showSuccess, setShowSuccess] = useState(false);
  const [isCheckingOut, setIsCheckingOut] = useState(false);
  const [isAddingNewCustomer, setIsAddingNewCustomer] = useState(false);
  const [newCustomerDetail, setNewCustomerDetail] = useState({ name: '', phone: '' });
  const [isFlahActive, setIsFlahActive] = useState(false);
  const [originalPrices, setOriginalPrices] = useState<{[id: string]: number}>({});
  const [showDraftsModal, setShowDraftsModal] = useState(false);
  const [customerSearchQuery, setCustomerSearchQuery] = useState('');
  const [showCustomerDropdown, setShowCustomerDropdown] = useState(false);

  const handleQuickAddCustomer = async () => {
    if (!newCustomerDetail.name.trim()) return;
    try {
      await api.addCustomer({ 
        name: newCustomerDetail.name.trim(), 
        phone: newCustomerDetail.phone, 
        debt: 0,
        due_date: null 
      });
      setIsAddingNewCustomer(false);
      setNewCustomerDetail({ name: '', phone: '' });
      setMessage({ text: language === 'ar' ? "تمت إضافة الزبون بنجاح." : "Customer added successfully.", type: 'success' });
      onRefresh();
    } catch (err) {
      console.error(err);
      setMessage({ text: language === 'ar' ? "فشل إضافة الزبون." : "Failed to add customer.", type: 'error' });
    }
  };

  const categoryCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    (products || []).forEach(p => {
      if (p.categoryId) counts[p.categoryId] = (counts[p.categoryId] || 0) + 1;
    });
    return counts;
  }, [products]);

  const filteredCategories = useMemo(() => {
    if (!categorySearch.trim()) return categories || [];
    const q = categorySearch.toLowerCase().trim();
    return (categories || []).filter(c => c.name.toLowerCase().includes(q));
  }, [categories, categorySearch]);

  const filteredProducts = useMemo(() => {
    const filtered = (products || []).filter(p => {
      if (p.isArchived) return false;
      const matchesCategory = !selectedCategoryId || p.categoryId === selectedCategoryId;
      const matchesSearch = p.name.toLowerCase().includes(search.toLowerCase()) || 
                           (p.barcode && p.barcode.includes(search));
      
      const minP = parseFloat(minPrice);
      const maxP = parseFloat(maxPrice);
      const minQ = parseInt(minQty);

      const matchesMinPrice = isNaN(minP) || p.price >= minP;
      const matchesMaxPrice = isNaN(maxP) || p.price <= maxP;
      const matchesMinQty = isNaN(minQ) || p.qty >= minQ;

      let matchesStockStatus = true;
      if (stockStatusFilter === 'inStock') matchesStockStatus = p.qty > 0;
      else if (stockStatusFilter === 'outOfStock') matchesStockStatus = p.qty === 0;
      else if (stockStatusFilter === 'lowStock') matchesStockStatus = p.qty > 0 && p.qty <= (p.minStock ?? 5);

      return matchesCategory && matchesSearch && matchesMinPrice && matchesMaxPrice && matchesMinQty && matchesStockStatus;
    });

    return filtered.sort((a, b) => {
      // Default: Best-sellers always appear first!
      if (sortBy === 'mostSold') {
        const soldDiff = (Number(b.soldQty) || 0) - (Number(a.soldQty) || 0);
        if (soldDiff !== 0) return soldDiff;
        // In-stock before out-of-stock
        const inStockA = a.qty > 0 ? 1 : 0;
        const inStockB = b.qty > 0 ? 1 : 0;
        if (inStockB !== inStockA) return inStockB - inStockA;
        return a.name.localeCompare(b.name);
      }
      if (sortBy === 'name') return a.name.localeCompare(b.name);
      if (sortBy === 'priceAsc') return a.price - b.price;
      if (sortBy === 'priceDesc') return b.price - a.price;
      if (sortBy === 'stock') return b.qty - a.qty;
      return 0;
    });
  }, [products, selectedCategoryId, search, minPrice, maxPrice, minQty, stockStatusFilter, sortBy]);

  // Auto-add if exact barcode match is found in search (scanner behavior)
  useEffect(() => {
    if (search.length >= 4) {
      const match = products.find(p => p.barcode === search);
      if (match && match.qty > 0) {
        addToCart(match);
        setSearch(''); // Clear for next scan
      }
    }
  }, [search, products]);

  const addToCart = (p: Product) => {
    setCart(prevCart => {
      const existing = prevCart.find(item => item.productId === p.id);
      if (existing) {
        if (existing.qty + 1 > p.qty) {
          setMessage({ text: language === 'ar' ? "الكمية المطلوبة تتجاوز المخزون" : "Requested quantity exceeds stock", type: 'error' });
          return prevCart;
        }
        return prevCart.map(item => item.productId === p.id ? { ...item, qty: item.qty + 1 } : item);
      }
      if (p.qty <= 0) {
        setMessage({ text: language === 'ar' ? "المنتج غير متوفر" : "Product out of stock", type: 'error' });
        return prevCart;
      }
      const priceToUse = isFlahActive ? Math.round(p.price * 1.1 * 100) / 100 : p.price;
      setOriginalPrices(prev => ({ ...prev, [p.id]: p.price }));
      return [...prevCart, { productId: p.id, name: p.name, price: priceToUse, qty: 1 }];
    });
  };

  const updateCartQty = (productId: string, newQty: number) => {
    if (newQty <= 0) {
      removeFromCart(productId);
      return;
    }
    const p = products.find(prod => prod.id === productId);
    if (p && newQty > p.qty) {
      setMessage({ text: language === 'ar' ? "الكمية المطلوبة تتجاوز المخزون" : "Requested quantity exceeds stock", type: 'error' });
      return;
    }
    setCart(cart.map(item => item.productId === productId ? { ...item, qty: newQty } : item));
  };

  const removeFromCart = (productId: string) => {
    setCart(cart.filter(item => item.productId !== productId));
  };

  const round2 = (v: number) => Math.round((Number(v || 0) + Number.EPSILON) * 100) / 100;
  const subtotal = round2(cart.reduce((sum, item) => sum + (Number(item.price) * Number(item.qty)), 0));
  const rawDiscountVal = parseFloat(discount) || 0;
  const discountVal = round2(Math.min(subtotal, Math.max(0, rawDiscountVal)));
  const total = round2(Math.max(0, subtotal - discountVal));
  const cashReceived = Math.max(0, parseFloat(receivedAmount) || 0);
  const change = round2(Math.max(0, cashReceived - total));

  // Cost and margin analysis for loss prevention
  const totalCost = round2(cart.reduce((sum, item) => {
    const prod = products.find(p => p.id === item.productId);
    const cost = (prod?.costPrice !== undefined && prod?.costPrice !== null && Number(prod.costPrice) > 0) ? Number(prod.costPrice) : Number(item.price);
    return sum + (cost * Number(item.qty));
  }, 0));

  const lossItems = cart.filter(item => {
    const prod = products.find(p => p.id === item.productId);
    return prod && prod.costPrice > 0 && item.price < prod.costPrice;
  });

  const isSellingAtLoss = (total < totalCost) || lossItems.length > 0;
  const estimatedLoss = round2(Math.max(0, totalCost - total));

  // Mixed payment values (clamped & rounded)
  const rawMixteCash = parseFloat(mixteCash) || 0;
  const rawMixteCheck = parseFloat(mixteCheck) || 0;
  const mixteCashVal = round2(Math.max(0, rawMixteCash));
  const mixteCheckVal = round2(Math.max(0, rawMixteCheck));
  const mixteDebtVal = round2(Math.max(0, total - mixteCashVal - mixteCheckVal));

  // Single check amount (partial check support)
  const parsedSingleCheck = checkAmount ? round2(parseFloat(checkAmount)) : total;
  const singleCheckDebtVal = paymentMethod === 'check' ? round2(Math.max(0, total - parsedSingleCheck)) : 0;

  const handleCheckoutInitiate = () => {
    if (cart.length === 0 || isCheckingOut) return;

    if (rawDiscountVal < 0 || rawDiscountVal > subtotal + 0.005) {
      setMessage({
        text: language === 'ar' ? "قيمة التخفيض غير صالحة" : "La remise doit être comprise entre 0 et le sous-total.",
        type: 'error'
      });
      return;
    }

    if (paymentMethod === 'debt' && !selectedCustomerId) {
      setMessage({ text: language === 'ar' ? "يرجى تحديد الزبون للدفع بالكريدي" : "Veuillez sélectionner un client pour le crédit", type: 'error' });
      return;
    }

    if (paymentMethod === 'check') {
      if (isNaN(parsedSingleCheck) || parsedSingleCheck <= 0 || parsedSingleCheck > total + 0.01) {
        setMessage({
          text: language === 'ar' ? "مبلغ الشيك غير صالح" : "Le montant du chèque doit être supérieur à 0 et inférieur ou égal au total.",
          type: 'error'
        });
        return;
      }
      if (singleCheckDebtVal > 0.005 && !selectedCustomerId) {
        setMessage({
          text: language === 'ar' ? "يرجى اختيار الزبون لتسجيل الباقي كدين (كريدي)" : "Veuillez sélectionner un client pour enregistrer le reste à payer (crédit).",
          type: 'error'
        });
        return;
      }
    }

    if (paymentMethod === 'mixte') {
      if (rawMixteCash < 0 || rawMixteCheck < 0) {
        setMessage({
          text: language === 'ar' ? "لا يمكن إدخال مبالغ سالبة في الدفع المختلط" : "Les montants Espèces / Chèque ne peuvent pas être négatifs.",
          type: 'error'
        });
        return;
      }
      if (mixteDebtVal > 0.005 && !selectedCustomerId) {
        setMessage({ text: t.selectCustomerRequiredForMixte || "Veuillez sélectionner un client pour le paiement mixte.", type: 'error' });
        return;
      }
      if (round2(mixteCashVal + mixteCheckVal) > round2(total) + 0.01) {
        setMessage({ text: language === 'ar' ? "مجموع الكاش والشيك أكبر من مبلغ الفاتورة" : "La somme Espèces + Chèque dépasse le total de la facture", type: 'error' });
        return;
      }
    }

    if (isSellingAtLoss) {
      setShowLossModal(true);
      return;
    }

    checkout();
  };

  const checkout = async () => {
    if (cart.length === 0 || isCheckingOut) return;
    setIsCheckingOut(true);

    try {
      const effectiveCheckAmount =
        paymentMethod === 'check'
          ? parsedSingleCheck
          : (paymentMethod === 'mixte' ? mixteCheckVal : null);
      const effectiveCashAmount =
        paymentMethod === 'mixte'
          ? mixteCashVal
          : (paymentMethod === 'cash' ? total : 0);
      const effectiveDebtAmount =
        paymentMethod === 'mixte'
          ? mixteDebtVal
          : (paymentMethod === 'debt' ? total : (paymentMethod === 'check' ? singleCheckDebtVal : 0));

      const saleResult = await api.createSale({
        total,
        subtotal,
        discount: discountVal,
        paymentMethod,
        customerId: selectedCustomerId || null,
        customerName: selectedCustomerId ? null : customerName,
        staffId: user?.id || user?.uid || 'anonymous',
        items: cart,
        checkNumber: (paymentMethod === 'check' || (paymentMethod === 'mixte' && mixteCheckVal > 0)) ? checkNumber : null,
        checkOwner: (paymentMethod === 'check' || (paymentMethod === 'mixte' && mixteCheckVal > 0)) ? (checkBank && checkBank !== 'بنك آخر...' ? `${checkBank} | ${checkOwner}` : checkOwner) : null,
        checkDueDate: (paymentMethod === 'check' || (paymentMethod === 'mixte' && mixteCheckVal > 0)) ? checkDueDate : null,
        checkAmount: effectiveCheckAmount,
        cashAmount: effectiveCashAmount,
        debtAmount: effectiveDebtAmount
      });

      if (saleResult.status === 'success') {
        const lastSaleData = {
          subtotal: subtotal,
          discount: discountVal,
          saleId: saleResult.id,
          invoiceNumber: saleResult.invoiceNumber,
          date: new Date().toISOString(),
          items: cart.map(i => ({ name: i.name, qty: i.qty, price: i.price })),
          total: total,
          clientName: selectedCustomerId 
            ? customers.find(c => c.id === selectedCustomerId)?.name 
            : (customerName || t.walkingCustomer),
          clientPhone: selectedCustomerId ? customers.find(c => c.id === selectedCustomerId)?.phone : undefined,
          clientAddress: selectedCustomerId ? customers.find(c => c.id === selectedCustomerId)?.address : undefined,
          staffName: user?.email || user?.username || '',
          paymentMethod: paymentMethod.toUpperCase(),
          cashAmount: paymentMethod === 'mixte' ? effectiveCashAmount : undefined,
          checkAmount: (paymentMethod === 'mixte' || paymentMethod === 'check') ? (effectiveCheckAmount ?? undefined) : undefined,
          debtAmount: (paymentMethod === 'mixte' || paymentMethod === 'check') ? effectiveDebtAmount : undefined,
          checkNumber: (paymentMethod === 'check' || (paymentMethod === 'mixte' && mixteCheckVal > 0)) ? checkNumber : undefined,
          checkOwner: (paymentMethod === 'check' || (paymentMethod === 'mixte' && mixteCheckVal > 0)) ? (checkBank && checkBank !== 'بنك آخر...' ? `${checkBank} | ${checkOwner}` : checkOwner) : undefined,
        };

        setCart([]);
        setSelectedCustomerId('');
        setCustomerName('');
        setCustomerSearchQuery('');
        setDiscount('0');
        setReceivedAmount('');
        setCheckNumber('');
        setCheckOwner('');
        setCheckBank('');
        setCheckDueDate('');
        setCheckAmount('');
        setMixteCash('');
        setMixteCheck('');
        setShowLossModal(false);
        setIsFlahActive(false);
        setOriginalPrices({});
        setShowSuccess(true);
        setTimeout(() => setShowSuccess(false), 3000);
        
        generateInvoicePDF(lastSaleData, language, settings);
        onRefresh();
      }
    } catch (err: any) {
      console.error(err);
      setMessage({ text: err?.message || (language === 'ar' ? 'فشلت العملية' : 'Checkout Failed'), type: 'error' });
    } finally {
      setIsCheckingOut(false);
    }
  };

  const handleHoldCart = async () => {
    if (cart.length === 0) return;
    try {
      await api.saveDraftSale({
        id: Date.now().toString(),
        customerId: selectedCustomerId,
        customerName: customerName,
        cartData: cart,
        discount: discountVal,
        paymentMethod: paymentMethod,
        total: total
      });
      setMessage({ text: language === 'ar' ? 'تم الحفظ في الانتظار' : 'Saved to drafts', type: 'success' });
      setCart([]);
      setSelectedCustomerId('');
      setCustomerName('');
      setCustomerSearchQuery('');
      setDiscount('0');
      setIsFlahActive(false);
      setOriginalPrices({});
      onRefresh();
    } catch (e) {
      setMessage({ text: language === 'ar' ? 'خطأ' : 'Error', type: 'error' });
    }
  };

  const handleResumeDraft = async (draft: any) => {
    try {
      const cartData = typeof draft.cartData === 'string' ? JSON.parse(draft.cartData) : draft.cartData;
      if (!Array.isArray(cartData)) {
        throw new Error('Corrupt draft cart data');
      }
      const safeCart = cartData;
      // Populate originalPrices from live product catalog so toggling FLAH never compounds prices
      const restoredOriginals: Record<string, number> = {};
      safeCart.forEach((item: any) => {
        const liveProd = products.find(p => p.id === item.productId);
        restoredOriginals[item.productId] = liveProd ? Number(liveProd.price) : Number(item.price);
      });
      setIsFlahActive(false);
      setOriginalPrices(restoredOriginals);
      setCart(safeCart);
      setSelectedCustomerId(draft.customerId || '');
      setCustomerName(draft.customerName || '');
      if (draft.customerId) {
        const found = customers.find(c => c.id === draft.customerId);
        if (found) setCustomerSearchQuery(found.name);
      } else {
        setCustomerSearchQuery('');
      }
      setDiscount((draft.discount || 0).toString());
      setPaymentMethod(draft.paymentMethod as any || 'cash');
      
      await api.deleteDraftSale(draft.id);
      setShowDraftsModal(false);
      onRefresh();
    } catch (e) {
      setMessage({ text: language === 'ar' ? 'خطأ' : 'Error resuming', type: 'error' });
    }
  };

  const handleDeleteDraft = async (id: string) => {
    try {
      await api.deleteDraftSale(id);
      onRefresh();
    } catch (e) {
      setMessage({ text: language === 'ar' ? 'خطأ' : 'Error deleting', type: 'error' });
    }
  };

  const handlePrintProforma = () => {
    if (cart.length === 0) return;
    const data = {
      saleId: 'PROFORMA',
      date: new Date().toISOString(),
      items: cart,
      total,
      subtotal,
      discount: discountVal,
      clientName: selectedCustomerId ? customers.find(c => c.id === selectedCustomerId)?.name : customerName,
      clientPhone: selectedCustomerId ? customers.find(c => c.id === selectedCustomerId)?.phone : undefined,
      clientAddress: selectedCustomerId ? customers.find(c => c.id === selectedCustomerId)?.address : undefined,
      staffName: user?.name || user?.username || 'Staff'
    };
    generateInvoicePDF(data, language, settings, true);
  };

  return (
    <div className="h-[calc(100vh-140px)] flex flex-col xl:flex-row gap-6 overflow-hidden -mt-2 relative">
      <AnimatePresence>
        {showSuccess && (
          <motion.div 
            initial={{ opacity: 0, scale: 0.9 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 1.1 }}
            className="absolute inset-0 z-[100] flex items-center justify-center pointer-events-none"
          >
            <div className="bg-accent text-white px-10 py-6 rounded-3xl shadow-2xl flex flex-col items-center gap-4 border-4 border-white/20 backdrop-blur-md">
               <div className="w-16 h-16 bg-white/20 rounded-full flex items-center justify-center">
                 <ShieldCheck className="w-10 h-10" />
               </div>
               <div className="text-center">
                 <h2 className="text-2xl font-black uppercase tracking-widest leading-none mb-1">{t.saleSuccess}</h2>
                 <p className="text-[10px] font-bold opacity-80 uppercase tracking-[0.2em]">{language === 'ar' ? "تم تحديث المخزون والسجلات" : "INVENTORY & RECORDS UPDATED"}</p>
               </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* --- Left Column: Categories Vertical Sidebar (Desktop) --- */}
      <div className="hidden xl:flex w-72 flex-col bg-card border border-border-subtle rounded-3xl overflow-hidden shadow-sm shrink-0 h-full">
        {/* Header with Search */}
        <div className="p-4 border-b border-border-subtle bg-bg-base/40 space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <div className="w-7 h-7 rounded-lg bg-accent/10 text-accent flex items-center justify-center">
                <LayoutGrid className="w-4 h-4" />
              </div>
              <span className="text-xs font-black uppercase tracking-wider text-text-main">{t.categories}</span>
            </div>
            <span className="text-[10px] font-mono font-bold text-text-secondary bg-card px-2.5 py-0.5 rounded-full border border-border-subtle shadow-2xs">
              {categories.length}
            </span>
          </div>

          {/* Quick search input */}
          <div className="relative group">
            <Search className="absolute top-1/2 -translate-y-1/2 left-3 w-3 h-3 text-text-secondary group-focus-within:text-accent transition-colors" />
            <input 
              type="text"
              placeholder={language === 'ar' ? 'تصفية الفئات...' : 'Filtrer catégories...'}
              value={categorySearch}
              onChange={e => setCategorySearch(e.target.value)}
              className="w-full bg-card border border-border-subtle rounded-xl py-1.5 pl-8 pr-7 text-xs font-bold text-text-main placeholder:text-text-secondary/40 outline-none focus:border-accent transition-all"
            />
            {categorySearch && (
              <button 
                onClick={() => setCategorySearch('')}
                className="absolute top-1/2 -translate-y-1/2 right-2 text-text-secondary hover:text-text-main p-0.5"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>
        </div>

        {/* Scrollable Categories List */}
        <div className="flex-1 overflow-y-auto p-2.5 space-y-1 custom-scrollbar">
          {/* All Categories item */}
          <button 
            onClick={() => setSelectedCategoryId('')}
            className={cn(
              "w-full px-3 py-2.5 rounded-xl text-xs font-black uppercase tracking-wider text-left transition-all flex items-center justify-between group cursor-pointer",
              selectedCategoryId === '' 
                ? "bg-accent text-white shadow-md shadow-accent/25" 
                : "text-text-secondary hover:bg-bg-base hover:text-text-main"
            )}
          >
            <div className="flex items-center gap-2.5 truncate">
              <div className={cn(
                "w-6 h-6 rounded-lg flex items-center justify-center text-[10px] shrink-0 font-bold",
                selectedCategoryId === '' ? "bg-white/20 text-white" : "bg-accent/10 text-accent"
              )}>
                <Package className="w-3.5 h-3.5" />
              </div>
              <span className="truncate">{t.allCategories}</span>
            </div>
            <span className={cn(
              "text-[10px] font-mono px-2 py-0.5 rounded-md font-bold shrink-0",
              selectedCategoryId === '' ? "bg-white/25 text-white" : "bg-bg-base text-text-secondary border border-border-subtle"
            )}>
              {products.length}
            </span>
          </button>

          {/* Individual Categories */}
          {filteredCategories.length === 0 ? (
            <div className="py-8 text-center text-text-secondary text-xs italic">
              {language === 'ar' ? 'لا توجد نتائج' : 'Aucune catégorie'}
            </div>
          ) : (
            filteredCategories.map(c => {
              const count = categoryCounts[c.id] || 0;
              const isSelected = selectedCategoryId === c.id;
              const initial = c.name.charAt(0).toUpperCase();

              return (
                <button 
                  key={c.id}
                  onClick={() => setSelectedCategoryId(c.id)}
                  title={c.name}
                  className={cn(
                    "w-full px-3 py-2.5 rounded-xl text-xs font-black uppercase tracking-wider text-left transition-all flex items-center justify-between group cursor-pointer",
                    isSelected 
                      ? "bg-accent text-white shadow-md shadow-accent/25" 
                      : "text-text-secondary hover:bg-bg-base hover:text-text-main"
                  )}
                >
                  <div className="flex items-center gap-2.5 truncate">
                    <div className={cn(
                      "w-6 h-6 rounded-lg flex items-center justify-center text-[10px] shrink-0 font-black",
                      isSelected 
                        ? "bg-white/20 text-white" 
                        : "bg-slate-100 dark:bg-slate-800 text-text-secondary group-hover:bg-accent/10 group-hover:text-accent transition-colors"
                    )}>
                      {initial}
                    </div>
                    <span className="truncate pr-1">{c.name}</span>
                  </div>
                  <span className={cn(
                    "text-[10px] font-mono px-2 py-0.5 rounded-md font-bold shrink-0",
                    isSelected ? "bg-white/25 text-white" : "bg-bg-base text-text-secondary border border-border-subtle"
                  )}>
                    {count}
                  </span>
                </button>
              );
            })
          )}
        </div>
      </div>

      {/* --- Middle: Product Catalog --- */}
      <div className="flex-1 flex flex-col gap-6 overflow-hidden h-full">
        {/* Search and Filters Strip */}
        <div className="bg-card border border-border-subtle rounded-2xl p-4 shadow-sm space-y-4">
          <div className="flex flex-col md:flex-row gap-4">
            <div className="relative flex-1 group">
              <Search className={cn(
                "absolute top-1/2 -translate-y-1/2 text-text-secondary w-4 h-4 transition-colors group-focus-within:text-accent", 
                language === 'ar' ? "right-4" : "left-4"
              )} />
              <input 
                placeholder={t.searchProducts} 
                className={cn(
                  "w-full bg-bg-base border border-border-subtle rounded-xl py-3 focus:border-accent focus:ring-4 focus:ring-accent/5 outline-none transition-all text-sm font-medium",
                  language === 'ar' ? "pr-12 pl-4 text-right" : "pl-12 pr-4"
                )}
                value={search || ''} onChange={e => setSearch(e.target.value)}
              />
            </div>
            
            <button
              onClick={() => setShowDraftsModal(true)}
              className="bg-bg-base border border-border-subtle text-text-main font-black text-xs uppercase tracking-widest px-6 py-3 rounded-xl hover:bg-warning hover:text-white transition-all flex items-center gap-2 shadow-sm relative group"
            >
              <CalendarClock className="w-4 h-4 group-hover:animate-pulse" />
              {language === 'ar' ? 'الانتظار' : 'Attente'}
              {draftSales?.length > 0 && (
                <span className="absolute -top-2 -right-2 bg-danger text-white text-[9px] font-black w-5 h-5 rounded-full flex items-center justify-center shadow-md">
                  {draftSales.length}
                </span>
              )}
            </button>
            
            {/* Mobile Categories (Horizontal) */}
            <div className="flex xl:hidden items-center gap-2 overflow-x-auto no-scrollbar pb-1">
              <button 
                onClick={() => setSelectedCategoryId('')}
                className={cn(
                  "px-4 py-2 rounded-xl text-[10px] font-black uppercase tracking-widest transition-all whitespace-nowrap border",
                  selectedCategoryId === '' ? "bg-accent text-white border-accent shadow-lg shadow-accent/20" : "bg-bg-base text-text-secondary border-border-subtle hover:border-accent/40"
                )}
              >
                {t.allCategories}
              </button>
              {(categories || []).map(c => (
                <button 
                  key={c.id}
                  onClick={() => setSelectedCategoryId(c.id)}
                  className={cn(
                    "px-4 py-2 rounded-xl text-[10px] font-black uppercase tracking-widest transition-all whitespace-nowrap border",
                    selectedCategoryId === c.id ? "bg-accent text-white border-accent shadow-lg shadow-accent/20" : "bg-bg-base text-text-secondary border-border-subtle hover:border-accent/40"
                  )}
                >
                  {c.name}
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-wrap gap-3 sm:gap-4 items-center justify-between border-t border-border-subtle pt-3 sm:pt-4">
             <div className="flex flex-wrap items-center gap-2.5 sm:gap-3">
               {/* Sort Selector: Best-sellers on top */}
               <div className="flex items-center gap-2 bg-bg-base px-3 py-1.5 rounded-xl border border-border-subtle">
                 <ArrowUpDown className="w-3.5 h-3.5 text-accent" />
                 <span className="text-[9px] font-black uppercase text-text-secondary tracking-widest">
                   {language === 'ar' ? 'الترتيب:' : language === 'fr' ? 'Tri:' : 'Sort:'}
                 </span>
                 <select 
                   className="bg-transparent text-xs font-bold outline-none border-b border-transparent focus:border-accent text-center cursor-pointer"
                   value={sortBy} 
                   onChange={e => setSortBy(e.target.value as any)}
                 >
                   <option value="mostSold">{language === 'ar' ? '🔥 الأكثر مبيعاً (افتراضي)' : language === 'fr' ? '🔥 Plus vendus (Défaut)' : '🔥 Best Sellers (Default)'}</option>
                   <option value="name">{language === 'ar' ? '🔤 الاسم (أ - ي)' : language === 'fr' ? '🔤 Nom (A - Z)' : '🔤 Name (A - Z)'}</option>
                   <option value="priceAsc">{language === 'ar' ? '💰 السعر (تصاعدي)' : language === 'fr' ? '💰 Prix croissant' : '💰 Price (Low to High)'}</option>
                   <option value="priceDesc">{language === 'ar' ? '💎 السعر (تنازلي)' : language === 'fr' ? '💎 Prix décroissant' : '💎 Price (High to Low)'}</option>
                   <option value="stock">{language === 'ar' ? '📦 المخزون المتوفر' : language === 'fr' ? '📦 Stock disponible' : '📦 In Stock Qty'}</option>
                 </select>
               </div>

               {/* Price Filter */}
               <div className="flex items-center gap-2 bg-bg-base px-3 py-1.5 rounded-xl border border-border-subtle">
                 <span className="text-[9px] font-black uppercase text-text-secondary tracking-widest">{t.price}:</span>
                 <input 
                   type="number" placeholder="min"
                   className="w-14 sm:w-16 bg-transparent text-xs font-bold outline-none border-b border-transparent focus:border-accent text-center"
                   value={minPrice || ''} onChange={e => setMinPrice(e.target.value)}
                 />
                 <span className="text-text-secondary text-[10px]">-</span>
                 <input 
                   type="number" placeholder="max"
                   className="w-14 sm:w-16 bg-transparent text-xs font-bold outline-none border-b border-transparent focus:border-accent text-center"
                   value={maxPrice || ''} onChange={e => setMaxPrice(e.target.value)}
                 />
               </div>

               {/* Stock Filter */}
               <div className="flex items-center gap-2 bg-bg-base px-3 py-1.5 rounded-xl border border-border-subtle">
                 <span className="text-[9px] font-black uppercase text-text-secondary tracking-widest">{t.stockStatus}:</span>
                 <select 
                   className="bg-transparent text-xs font-bold outline-none border-b border-transparent focus:border-accent text-center cursor-pointer"
                   value={stockStatusFilter || ''} onChange={e => setStockStatusFilter(e.target.value as any)}
                 >
                   <option value="all">{language === 'ar' ? "الكل" : language === 'fr' ? "Tous" : "All"}</option>
                   <option value="inStock">{t.inStock}</option>
                   <option value="lowStock">{t.lowStock}</option>
                   <option value="outOfStock">{t.outOfStock}</option>
                 </select>
               </div>
             </div>

             <div className="flex items-center gap-3 ml-auto">
               <span className="text-[10px] font-mono font-bold text-text-secondary">
                 {filteredProducts.length} {language === 'ar' ? 'منتج' : language === 'fr' ? 'articles' : 'items'}
               </span>
               <button 
                  onClick={() => { setMinPrice(''); setMaxPrice(''); setMinQty(''); setSearch(''); setSelectedCategoryId(''); setStockStatusFilter('all'); setSortBy('mostSold'); }}
                  className="text-[9px] font-black text-text-secondary hover:text-accent uppercase tracking-widest transition-colors flex items-center gap-1.5 bg-bg-base hover:bg-slate-100 dark:hover:bg-slate-800 px-2.5 py-1.5 rounded-lg border border-border-subtle"
               >
                  <X className="w-3 h-3" />
                  {language === 'ar' ? "إعادة" : language === 'fr' ? "Réinitialiser" : "Reset"}
               </button>
             </div>
          </div>
        </div>

        {/* Product Grid */}
        <div className="flex-1 overflow-y-auto pr-2 custom-scrollbar">
          <div className="grid grid-cols-[repeat(auto-fill,minmax(215px,1fr))] gap-3 sm:gap-4 pb-10">
            {filteredProducts.map(p => {
              const inCart = cart.find(item => item.productId === p.id);
              const isTopSeller = (Number(p.soldQty) || 0) > 0;
              const isLowStock = p.qty > 0 && p.qty <= (p.minStock ?? 5);
              const isOutOfStock = p.qty <= 0;

              return (
                <motion.button 
                  key={p.id}
                  layout
                  initial={{ opacity: 0, scale: 0.95 }}
                  animate={{ opacity: 1, scale: 1 }}
                  whileTap={{ scale: 0.97 }}
                  disabled={isOutOfStock}
                  onClick={() => addToCart(p)}
                  title={p.name}
                  className={cn(
                    "group relative flex flex-col justify-between p-4 rounded-2xl sm:rounded-3xl border text-left transition-all hover:shadow-xl hover:-translate-y-1 active:shadow-none select-none min-h-[180px] sm:min-h-[195px]",
                    isOutOfStock 
                      ? "bg-red-50/20 dark:bg-red-950/10 border-danger/30 opacity-70 cursor-not-allowed" 
                      : inCart 
                        ? "bg-accent/[0.04] dark:bg-accent/[0.08] border-accent ring-2 ring-accent/40 shadow-sm"
                        : "bg-card border-border-subtle hover:border-accent/60 shadow-xs",
                    isLowStock && !inCart && "border-amber-300 dark:border-amber-500/50 ring-1 ring-amber-400/20",
                    language === 'ar' && "text-right"
                  )}
                >
                  <div className="w-full space-y-2">
                    {/* Header Row: Category & Badges */}
                    <div className="flex items-center justify-between gap-1.5 min-w-0">
                      <span 
                        className="text-[10px] font-bold text-text-secondary uppercase tracking-wider truncate flex-1 min-w-0" 
                        title={categories.find(c => c.id === p.categoryId)?.name || t.noCategory}
                      >
                        {categories.find(c => c.id === p.categoryId)?.name || t.noCategory}
                      </span>
                      <div className="flex items-center gap-1 shrink-0">
                        {isTopSeller && (
                          <span 
                            className="inline-flex items-center gap-1 text-[9.5px] font-black uppercase px-2 py-0.5 rounded-full bg-amber-500/10 text-amber-700 dark:text-amber-400 border border-amber-500/25 shadow-2xs"
                            title={`${p.soldQty} vendus au total`}
                          >
                            <Flame className="w-2.5 h-2.5 fill-amber-500 text-amber-500" />
                            <span>{p.soldQty >= 1000 ? `${(p.soldQty / 1000).toFixed(1)}k` : p.soldQty}</span>
                          </span>
                        )}
                        {inCart && (
                          <span className="inline-flex items-center justify-center h-5 px-1.5 rounded-full bg-accent text-white text-[10px] font-black shadow-xs ring-1 ring-white dark:ring-slate-900 animate-in zoom-in-75 duration-150">
                            x{inCart.qty}
                          </span>
                        )}
                      </div>
                    </div>

                    {/* Product Name - NEVER cut off / no line-clamp */}
                    <h4 
                      className="font-black text-[13px] sm:text-sm text-text-main group-hover:text-accent transition-colors leading-snug break-words tracking-tight" 
                      title={p.name}
                    >
                      {p.name}
                    </h4>

                    {/* Stock Status Badge if critical */}
                    {isOutOfStock ? (
                      <span className="inline-block text-[9px] font-black uppercase bg-danger/15 text-danger px-2 py-0.5 rounded-md">
                        {language === 'ar' ? 'نفذت الكمية' : 'RUPTURE'}
                      </span>
                    ) : isLowStock ? (
                      <span className="inline-block text-[9px] font-black uppercase px-2 py-0.5 rounded-md bg-amber-50 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300 border border-amber-200 dark:border-amber-800/60">
                        {language === 'ar' ? 'مخزون ضعيف' : 'Stock faible'}
                      </span>
                    ) : null}
                  </div>

                  {/* Bottom Row: Price & Stock & Quick Add */}
                  <div className="w-full mt-4 pt-3 border-t border-border-subtle/50 flex flex-col gap-2">
                    <div className="flex items-baseline justify-between">
                      <div className="flex items-baseline gap-1">
                        <span className="text-lg sm:text-xl font-black text-text-main font-mono tracking-tight">
                          {formatNumber(p.price)}
                        </span>
                        <span className="text-[10px] font-bold text-text-secondary uppercase">{t.currency}</span>
                      </div>
                      
                      {/* Plus icon on hover */}
                      <div className="w-7 h-7 rounded-xl bg-slate-100 dark:bg-slate-800 text-text-secondary group-hover:bg-accent group-hover:text-white flex items-center justify-center transition-all opacity-80 group-hover:opacity-100 group-hover:scale-110 shadow-2xs">
                        <Plus className="w-4 h-4 stroke-[2.5]" />
                      </div>
                    </div>
                    
                    <div className="flex items-center justify-between text-[10px] text-text-secondary font-bold">
                      <div className={cn(
                        "flex items-center gap-1.5",
                        isLowStock ? "text-amber-600 dark:text-amber-400" : isOutOfStock ? "text-danger" : "text-text-secondary"
                      )}>
                        <Package className="w-3.5 h-3.5 shrink-0" />
                        <span className="font-mono font-black">{p.qty}</span>
                        <span className="opacity-75">{language === 'ar' ? 'بالمخزون' : 'en stock'}</span>
                      </div>
                      {p.barcode && (
                        <span className="font-mono text-[9px] opacity-0 group-hover:opacity-100 transition-opacity truncate max-w-[80px]">
                          {p.barcode}
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Subtle hover glow */}
                  <div className="absolute inset-0 bg-accent/[0.02] opacity-0 group-hover:opacity-100 transition-opacity pointer-events-none rounded-2xl sm:rounded-3xl" />
                </motion.button>
              );
            })}
            {filteredProducts.length === 0 && (
              <div className="col-span-full py-20 flex flex-col items-center justify-center text-text-secondary opacity-40 grayscale">
                <Search className="w-12 h-12 mb-4" />
                <p className="text-xs font-black uppercase tracking-[0.3em]">{language === 'ar' ? "لا توجد نتائج" : language === 'fr' ? "Aucun résultat" : "No matches found"}</p>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* --- Right: Checkout / Receipt Panel --- */}
      <div className="w-full lg:w-[470px] xl:w-[520px] shrink-0 h-full flex flex-col bg-card border border-border-subtle rounded-2xl shadow-xl relative z-10">
        <div className="px-5 py-3.5 border-b border-border-subtle flex items-center justify-between bg-bg-base/40 rounded-t-2xl">
           <div className="flex flex-col">
             <span className="text-[9px] font-black text-text-secondary uppercase tracking-[0.2em]">{language === 'ar' ? "فاتورة" : language === 'fr' ? "TICKET" : "Receipt"}</span>
             <h3 className="text-xs font-bold text-text-main uppercase tracking-widest flex items-center gap-2">
               <span>{language === 'ar' ? "سلة التسوق" : language === 'fr' ? "PANIER ACTUEL" : "Current Cart"}</span>
               {cart.length > 0 && (
                 <span className="bg-accent text-white text-[10px] px-2 py-0.5 rounded-full font-black shadow-xs">
                   {cart.length} {language === 'ar' ? 'سلعة' : language === 'fr' ? 'articles' : 'items'}
                 </span>
               )}
             </h3>
           </div>
           <div className="flex items-center gap-2">
             <button 
                onClick={() => {
                  const newActive = !isFlahActive;
                  setIsFlahActive(newActive);
                  if (newActive) {
                    setCart(cart.map(item => {
                      const base = originalPrices[item.productId] ?? item.price;
                      return { ...item, price: Math.round(base * 1.1 * 100) / 100 };
                    }));
                  } else {
                    setCart(cart.map(item => ({ ...item, price: originalPrices[item.productId] ?? item.price })));
                  }
                }}
                className={cn(
                  "px-2.5 py-1.5 border rounded-lg transition-all flex items-center gap-1.5 text-xs shadow-xs",
                  isFlahActive ? "bg-accent text-white border-accent shadow-accent/20" : "bg-card text-text-secondary border-border-subtle hover:bg-bg-base"
                )}
             >
               <Sparkles className="w-3.5 h-3.5" />
               <span className="text-[9px] font-black uppercase tracking-wider">{isFlahActive ? (language === 'ar' ? 'فلاح نشط' : 'FLAH ON') : 'FLAH 10%'}</span>
             </button>
             <div className="bg-accent/10 text-accent p-1.5 rounded-lg">
               <ShoppingCart className="w-4 h-4" />
             </div>
           </div>
        </div>

        <div className="flex-1 overflow-y-auto px-3.5 py-2.5 space-y-1.5 custom-scrollbar">
          <AnimatePresence initial={false}>
            {cart.map(item => (
              <motion.div 
                key={item.productId}
                initial={{ x: 15, opacity: 0 }}
                animate={{ x: 0, opacity: 1 }}
                exit={{ x: -15, opacity: 0 }}
                className="group flex items-center justify-between p-2.5 rounded-xl bg-bg-base/40 hover:bg-card hover:shadow-xs transition-all border border-border-subtle/50 hover:border-accent/40 gap-2"
              >
                {/* Product Name & Unit Price */}
                <div className={cn("flex-1 min-w-0 flex flex-col", language === 'ar' ? "text-right" : "text-left")}>
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="font-bold text-[12px] text-text-main group-hover:text-accent transition-colors break-words leading-tight" title={item.name}>
                      {item.name}
                    </span>
                    {(() => {
                      const prod = products.find(p => p.id === item.productId);
                      if (prod && prod.costPrice > 0 && item.price < prod.costPrice) {
                        return (
                          <span className="text-[8px] font-black uppercase px-1.5 py-0.5 rounded bg-red-100 dark:bg-red-950/50 text-red-700 dark:text-red-400 border border-red-200 dark:border-red-800/50 shrink-0">
                            ⚠️ {t.sellingAtLossBadge || "Vente à perte"}
                          </span>
                        );
                      }
                      return null;
                    })()}
                  </div>
                  <span className="text-[10px] font-semibold text-text-secondary mt-0.5">
                    {formatNumber(item.price)} <span className="text-[9px] opacity-75">{t.currency}</span> / {(item as any).unitLabel || (language === 'ar' ? 'وحدة' : language === 'fr' ? 'unité' : 'unit')}
                  </span>
                </div>
                
                {/* Quantity Controls */}
                <div className="flex items-center gap-0.5 bg-card border border-border-subtle rounded-lg p-0.5 shadow-2xs shrink-0">
                  <button 
                    onClick={() => updateCartQty(item.productId, item.qty - 1)}
                    className="w-6 h-6 flex items-center justify-center rounded hover:bg-bg-base text-text-secondary text-xs font-bold transition-colors"
                  >
                    -
                  </button>
                  <input 
                    type="number"
                    min="0.01"
                    step="any"
                    value={item.qty}
                    onFocus={e => e.target.select()}
                    onChange={e => {
                      const raw = e.target.value;
                      if (raw === '') return;
                      const val = parseFloat(raw);
                      if (!isNaN(val) && val > 0) {
                        updateCartQty(item.productId, val);
                      }
                    }}
                    onBlur={e => {
                      const val = parseFloat(e.target.value);
                      if (isNaN(val) || val <= 0) {
                        updateCartQty(item.productId, 1);
                      }
                    }}
                    className="w-10 text-center text-xs font-black text-text-main bg-transparent outline-none [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                  />
                  <button 
                    onClick={() => updateCartQty(item.productId, item.qty + 1)}
                    className="w-6 h-6 flex items-center justify-center rounded hover:bg-bg-base text-text-secondary text-xs font-bold transition-colors"
                  >
                    +
                  </button>
                </div>

                {/* Subtotal */}
                <div className="text-right shrink-0 min-w-[65px]">
                  <div className="font-black text-[12px] text-text-main tracking-tight">
                    {formatNumber((item.price * item.qty))}
                  </div>
                  <span className="text-[8px] text-text-secondary font-bold uppercase">{t.currency}</span>
                </div>

                {/* Delete button */}
                <button 
                  onClick={() => removeFromCart(item.productId)}
                  className="p-1.5 text-text-secondary hover:text-danger hover:bg-red-50 rounded-lg transition-colors shrink-0 opacity-60 hover:opacity-100"
                  title={language === 'ar' ? 'حذف' : 'Supprimer'}
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </motion.div>
            ))}
          </AnimatePresence>
          {cart.length === 0 && (
            <div className="h-full min-h-[160px] flex flex-col items-center justify-center text-text-secondary opacity-30 px-6 text-center">
              <div className="w-12 h-12 rounded-full border-2 border-dashed border-border-subtle mb-3 flex items-center justify-center rotate-12">
                <Package className="w-6 h-6 -rotate-12" />
              </div>
              <p className="text-[10px] font-black uppercase tracking-[0.2em] leading-relaxed">
                {language === 'ar' ? "أضف منتجات للبدء بالعملية" : language === 'fr' ? "PRÊT POUR LA PROCHAINE TRANSACTION" : "Ready for next transaction"}
              </p>
            </div>
          )}
        </div>

        <div className="px-5 py-4 border-t border-border-subtle bg-bg-base/40 space-y-3 rounded-b-2xl">
          {/* Payment Method Tabs */}
          <div className="grid grid-cols-5 gap-1 bg-card p-1 rounded-2xl border border-border-subtle shadow-inner">
            {(['cash', 'card', 'debt', 'check', 'mixte'] as const).map(method => (
               <button
                key={method}
                onClick={() => setPaymentMethod(method)}
                className={cn(
                  "py-2 rounded-xl text-[9px] font-black uppercase tracking-widest transition-all",
                  paymentMethod === method ? "bg-accent text-white shadow-md shadow-accent/20" : "text-text-secondary hover:bg-bg-base"
                )}
              >
                {t[method]}
              </button>
            ))}
          </div>

          <div className="space-y-4">
             {/* Customer Selection (Always Visible) */}
             <div className="space-y-2 animate-in fade-in slide-in-from-top-2 duration-300">
               <div className="flex items-center justify-between px-1">
                 <label className="text-[10px] font-black uppercase text-text-secondary tracking-widest">{language === 'ar' ? "ملف الزبون" : language === 'fr' ? "LIEN CLIENT" : "Customer Link"}</label>
                 <button 
                   onClick={() => setIsAddingNewCustomer(!isAddingNewCustomer)}
                   className="text-[9px] font-black text-accent hover:underline uppercase tracking-widest flex items-center gap-1"
                 >
                   {isAddingNewCustomer ? (language === 'ar' ? "إلغاء" : language === 'fr' ? "ANNULER" : "CANCEL") : (
                     <>
                       <UserPlus className="w-2.5 h-2.5" />
                       {t.quickAdd}
                     </>
                   )}
                 </button>
               </div>
               
               {isAddingNewCustomer ? (
                 <div className="space-y-3 p-4 bg-bg-base/50 rounded-2xl border border-dashed border-accent/30 animate-in zoom-in-95 duration-200">
                    <div className="space-y-1">
                      <input 
                        placeholder={t.customerName}
                        className="w-full bg-card text-text-main border border-border-subtle rounded-xl px-4 py-2 text-xs font-bold outline-none focus:border-accent"
                        value={newCustomerDetail.name}
                        onChange={e => setNewCustomerDetail({...newCustomerDetail, name: e.target.value})}
                      />
                    </div>
                    <div className="space-y-1">
                      <input 
                        placeholder={language === 'ar' ? "رقم الهاتف" : language === 'fr' ? "Téléphone" : "Phone"}
                        className="w-full bg-card text-text-main border border-border-subtle rounded-xl px-4 py-2 text-xs font-bold outline-none focus:border-accent"
                        value={newCustomerDetail.phone}
                        onChange={e => setNewCustomerDetail({...newCustomerDetail, phone: e.target.value})}
                      />
                    </div>
                    <button 
                      onClick={handleQuickAddCustomer}
                      disabled={!newCustomerDetail.name.trim()}
                      className="w-full bg-accent text-white py-2 rounded-xl text-[10px] font-black uppercase tracking-widest disabled:opacity-50"
                    >
                      {t.save}
                    </button>
                 </div>
               ) : (
                 <div className="space-y-2">
                   <div className="relative group">
                      <Users className={cn(
                        "absolute top-1/2 -translate-y-1/2 w-4 h-4 text-text-secondary transition-colors group-focus-within:text-accent z-10",
                        language === 'ar' ? "right-3.5" : "left-3.5"
                      )} />
                      
                      <div 
                        className={cn(
                          "w-full bg-card border border-border-subtle rounded-2xl py-3 px-10 text-xs font-bold text-text-main focus-within:border-accent focus-within:ring-4 focus-within:ring-accent/5 outline-none transition-all shadow-sm cursor-text relative flex items-center",
                          language === 'ar' && "text-right"
                        )}
                      >
                        <input
                           placeholder={language === 'ar' ? "إختر زبون... (بحث)" : language === 'fr' ? "Chercher un compte..." : "Search Account..."}
                           className="w-full bg-transparent outline-none cursor-text"
                           value={customerSearchQuery}
                           onChange={(e) => {
                             setCustomerSearchQuery(e.target.value);
                             setShowCustomerDropdown(true);
                             if (selectedCustomerId) {
                               setSelectedCustomerId('');
                               setCustomerName('');
                             }
                           }}
                           onFocus={() => {
                             setShowCustomerDropdown(true);
                           }}
                        />
                      </div>
                      <ChevronDown className={cn(
                        "absolute top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-text-secondary pointer-events-none opacity-50 z-10",
                        language === 'ar' ? "left-3.5" : "right-3.5"
                      )} />

                      {showCustomerDropdown && (
                        <>
                          <div 
                            className="fixed inset-0 z-40" 
                            onClick={() => {
                              setShowCustomerDropdown(false);
                              if (!selectedCustomerId) setCustomerSearchQuery('');
                            }}
                          />
                          <div className="absolute top-full mt-2 w-full bg-card border border-border-subtle rounded-2xl shadow-xl z-50 max-h-60 overflow-y-auto overflow-x-hidden">
                            {customers.filter(c => c.name.toLowerCase().includes(customerSearchQuery.toLowerCase())).map(c => (
                              <button
                                key={c.id}
                                onClick={() => {
                                  setSelectedCustomerId(c.id);
                                  setCustomerName('');
                                  setCustomerSearchQuery(c.name);
                                  setShowCustomerDropdown(false);
                                }}
                                className={cn(
                                  "w-full px-4 py-3 text-xs font-bold hover:bg-bg-base border-b border-border-subtle last:border-0 transition-colors",
                                  language === 'ar' ? "text-right" : "text-left",
                                  selectedCustomerId === c.id ? "bg-accent/10 text-accent" : "text-text-main"
                                )}
                              >
                                {c.name} {c.debt > 0 ? <span className="text-danger mx-1">({language === 'ar' ? 'دين' : language === 'fr' ? 'Dette' : 'Debt'}: {formatNumber(c.debt)})</span> : ''}
                              </button>
                            ))}
                            {customers.filter(c => c.name.toLowerCase().includes(customerSearchQuery.toLowerCase())).length === 0 && (
                              <div className="px-4 py-3 text-xs font-bold text-text-secondary text-center opacity-60">
                                {language === 'ar' ? 'لا توجد نتائج' : 'Aucun résultat'}
                              </div>
                            )}
                          </div>
                        </>
                      )}
                    </div>
                   
                   {!selectedCustomerId && (
                      <div className="relative group animate-in fade-in slide-in-from-top-2 duration-300">
                        <User className={cn("absolute top-1/2 -translate-y-1/2 w-4 h-4 text-text-secondary opacity-50 transition-colors group-focus-within:text-accent", language === 'ar' ? "right-3.5" : "left-3.5")} />
                        <input 
                          placeholder={t.walkingCustomer}
                          className={cn("w-full bg-card border border-border-subtle rounded-xl py-3 px-10 text-xs font-bold text-text-main focus:border-accent outline-none shadow-sm", language === 'ar' && "text-right")}
                          value={customerName}
                          onChange={e => setCustomerName(e.target.value)}
                        />
                      </div>
                   )}
                 </div>
               )}
             </div>

             {paymentMethod === 'cash' && (
                <div className="grid grid-cols-2 gap-3 animate-in fade-in slide-in-from-top-2 duration-300">
                  <div className="space-y-1.5">
                    <label className="text-[9px] font-black uppercase text-text-secondary tracking-widest px-1">{t.received}</label>
                    <input 
                      type="number"
                      placeholder="0.00"
                      className="w-full bg-card border border-border-subtle rounded-xl px-4 py-2.5 text-xs font-black text-text-main focus:border-accent outline-none shadow-sm"
                      value={receivedAmount || ''} onChange={e => setReceivedAmount(e.target.value)}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="text-[9px] font-black uppercase text-text-secondary tracking-widest px-1">{t.change}</label>
                    <div className="w-full bg-card border border-border-subtle rounded-xl px-4 py-2.5 text-xs font-black text-accent shadow-inner text-center">
                      {formatNumber(change)}
                    </div>
                  </div>
                </div>
             )}

             {paymentMethod === 'mixte' && (
                <div className="space-y-3 animate-in fade-in slide-in-from-top-2 duration-300 bg-card/90 p-3 rounded-2xl border border-border-subtle">
                  <div className="text-[10px] font-black uppercase text-text-secondary tracking-widest px-1 flex items-center justify-between">
                    <span>{language === 'ar' ? 'تفاصيل الدفع المختلط' : 'Détail Paiement Mixte'}</span>
                    <span className="text-accent">{formatNumber(total)} {t.currency}</span>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <label className="text-[9px] font-black uppercase text-text-secondary tracking-widest px-1">
                        💵 {t.mixteCash || "Montant Espèces"}
                      </label>
                      <input 
                        type="number"
                        placeholder="0.00"
                        className="w-full bg-bg-base border border-border-subtle rounded-xl px-3 py-2 text-xs font-black text-text-main focus:border-accent outline-none shadow-xs"
                        value={mixteCash || ''} 
                        onChange={e => setMixteCash(e.target.value)}
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="text-[9px] font-black uppercase text-text-secondary tracking-widest px-1">
                        🏦 {t.mixteCheck || "Montant Chèque"}
                      </label>
                      <input 
                        type="number"
                        placeholder="0.00"
                        className="w-full bg-bg-base border border-border-subtle rounded-xl px-3 py-2 text-xs font-black text-text-main focus:border-accent outline-none shadow-xs"
                        value={mixteCheck || ''} 
                        onChange={e => setMixteCheck(e.target.value)}
                      />
                    </div>
                  </div>

                  {parseFloat(mixteCheck) > 0 && (
                    <div className="p-2.5 rounded-xl bg-bg-base/60 border border-border-subtle space-y-2">
                      <div className="space-y-1">
                        <label className="text-[8px] font-black uppercase text-text-secondary tracking-widest px-1">{language === 'ar' ? 'البنك' : 'Banque'}</label>
                        <select 
                          className="w-full bg-card border border-border-subtle rounded-lg px-2.5 py-1.5 text-xs font-bold text-text-main focus:border-accent outline-none"
                          value={checkBank || ''} onChange={e => setCheckBank(e.target.value)}
                        >
                          <option value="">{language === 'ar' ? 'اختر البنك' : 'Choisir la banque'}</option>
                          {moroccanBanks.map(b => <option key={b} value={b}>{b}</option>)}
                        </select>
                      </div>
                      <div className="grid grid-cols-2 gap-2">
                        <div className="space-y-1">
                          <label className="text-[8px] font-black uppercase text-text-secondary tracking-widest px-1">{t.checkNumber}</label>
                          <input 
                            placeholder="N° Chèque"
                            className="w-full bg-card border border-border-subtle rounded-lg px-2.5 py-1.5 text-xs font-bold text-text-main focus:border-accent outline-none"
                            value={checkNumber || ''} onChange={e => setCheckNumber(e.target.value)}
                          />
                        </div>
                        <div className="space-y-1">
                          <label className="text-[8px] font-black uppercase text-text-secondary tracking-widest px-1">{language === 'ar' ? 'تاريخ الاستحقاق' : 'Échéance'}</label>
                          <input 
                            type="date"
                            className="w-full bg-card border border-border-subtle rounded-lg px-2.5 py-1.5 text-xs font-bold text-text-main focus:border-accent outline-none"
                            value={checkDueDate || ''} onChange={e => setCheckDueDate(e.target.value)}
                          />
                        </div>
                      </div>
                      <div className="space-y-1">
                        <label className="text-[8px] font-black uppercase text-text-secondary tracking-widest px-1">{t.checkOwner}</label>
                        <input 
                          placeholder={t.customerName}
                          className="w-full bg-card border border-border-subtle rounded-lg px-2.5 py-1.5 text-xs font-bold text-text-main focus:border-accent outline-none"
                          value={checkOwner || ''} onChange={e => setCheckOwner(e.target.value)}
                        />
                      </div>
                    </div>
                  )}

                  <div className="p-2.5 rounded-xl bg-orange-50 dark:bg-orange-950/40 border border-orange-200 dark:border-orange-800/50 flex items-center justify-between text-xs font-bold">
                    <span className="text-[9px] uppercase tracking-wider text-orange-800 dark:text-orange-300">
                      📝 {t.mixteDebt || "Reste à Crédit (Dette)"} :
                    </span>
                    <span className="font-black text-orange-900 dark:text-orange-200 text-sm">
                      {formatNumber(mixteDebtVal)} {t.currency}
                    </span>
                  </div>

                  {!selectedCustomerId && (
                    <div className="text-[10px] font-bold text-danger px-1">
                      ⚠️ {t.selectCustomerRequiredForMixte || "Veuillez sélectionner un client pour le paiement mixte."}
                    </div>
                  )}
                </div>
             )}

             {paymentMethod === 'check' && (
                <div className="space-y-3 animate-in fade-in slide-in-from-top-2 duration-300">
                  <div className="space-y-1.5">
                    <label className="text-[9px] font-black uppercase text-text-secondary tracking-widest px-1">{language === 'ar' ? 'البنك' : 'Bank'}</label>
                    <select 
                      className="w-full bg-card border border-border-subtle rounded-xl px-4 py-2.5 text-xs font-black text-text-main focus:border-accent outline-none shadow-sm"
                      value={checkBank || ''} onChange={e => setCheckBank(e.target.value)}
                    >
                      <option value="">{language === 'ar' ? 'اختر البنك' : 'Select Bank'}</option>
                      {moroccanBanks.map(b => <option key={b} value={b}>{b}</option>)}
                    </select>
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1.5">
                      <label className="text-[9px] font-black uppercase text-text-secondary tracking-widest px-1">{t.checkNumber}</label>
                      <input 
                        placeholder="XXXX-XXXX"
                        className="w-full bg-card border border-border-subtle rounded-xl px-4 py-2.5 text-xs font-black text-text-main focus:border-accent outline-none shadow-sm"
                        value={checkNumber || ''} onChange={e => setCheckNumber(e.target.value)}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <label className="text-[9px] font-black uppercase text-text-secondary tracking-widest px-1">{t.checkOwner}</label>
                      <input 
                        placeholder={t.customerName}
                        className="w-full bg-card border border-border-subtle rounded-xl px-4 py-2.5 text-xs font-black text-text-main focus:border-accent outline-none shadow-sm"
                        value={checkOwner || ''} onChange={e => setCheckOwner(e.target.value)}
                      />
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1.5">
                      <label className="text-[9px] font-black uppercase text-text-secondary tracking-widest px-1">{language === 'ar' ? 'المبلغ بالدرهم' : 'Montant du Chèque'}</label>
                      <input 
                        type="number"
                        placeholder={total.toString()}
                        className="w-full bg-card border border-border-subtle rounded-xl px-4 py-2.5 text-xs font-black text-text-main focus:border-accent outline-none shadow-sm"
                        value={checkAmount || ''} onChange={e => setCheckAmount(e.target.value)}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <label className="text-[9px] font-black uppercase text-text-secondary tracking-widest px-1">{language === 'ar' ? 'تاريخ الدفع' : 'Due Date'}</label>
                      <input 
                        type="date"
                        className="w-full bg-card border border-border-subtle rounded-xl px-4 py-2.5 text-xs font-black text-text-main focus:border-accent outline-none shadow-sm"
                        value={checkDueDate || ''} onChange={e => setCheckDueDate(e.target.value)}
                      />
                    </div>
                  </div>
                </div>
             )}
          </div>

          {/* Pricing Summary */}
          <div className="space-y-2 pt-1 border-t border-border-subtle/60">
            <div className="flex justify-between items-center px-1">
               <span className="text-[10px] font-black uppercase text-text-secondary tracking-wider">{t.subtotal}</span>
               <span className="text-xs font-bold text-text-main">{formatNumber(subtotal)} {t.currency}</span>
            </div>
            
            <div className="flex justify-between items-center px-1">
               <span className="text-[10px] font-black uppercase text-text-secondary tracking-wider">{t.discount}</span>
               <div className="flex items-center gap-1">
                 <input 
                    type="number" 
                    min="0"
                    max={subtotal}
                    step="0.01"
                    className="w-16 bg-card border border-border-subtle rounded-md px-1.5 py-0.5 text-right text-xs font-black text-danger outline-none focus:border-danger"
                    value={discount || ''} onChange={e => setDiscount(e.target.value)}
                  />
                 <span className="text-[10px] font-bold text-text-secondary">{t.currency}</span>
               </div>
            </div>

            {isSellingAtLoss && (
              <div className="bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800/50 rounded-xl p-2 flex items-center justify-between text-red-700 dark:text-red-400 animate-pulse">
                <span className="text-[10px] font-black uppercase tracking-wider flex items-center gap-1">
                  <AlertTriangle className="w-3.5 h-3.5" />
                  {language === 'ar' ? 'تنبيه : بيع بالخسارة' : 'Alerte : Vente à perte'}
                </span>
                {canViewCostPrice && (
                  <span className="text-xs font-black">
                    -{formatNumber(estimatedLoss)} {t.currency}
                  </span>
                )}
              </div>
            )}

            <div className="flex flex-wrap items-baseline justify-between py-1 border-t border-border-subtle/40 gap-2">
              <span className="text-2xl md:text-3xl font-black text-text-main tracking-tight break-all">{formatNumber(total)}</span>
              <span className="text-xs font-black text-accent uppercase tracking-wider">{t.currency}</span>
            </div>

            <div className="flex flex-col gap-1.5">
              <div className="grid grid-cols-2 gap-1.5">
                 <button 
                  disabled={cart.length === 0}
                  onClick={handlePrintProforma}
                  className="bg-card border border-border-subtle text-text-main font-black text-[9px] uppercase tracking-wider py-2 px-2 rounded-lg hover:bg-accent hover:text-white hover:border-accent transition-all flex items-center justify-center gap-1.5 disabled:opacity-30 shadow-2xs"
                >
                  <Printer className="w-3.5 h-3.5" />
                  {language === 'ar' ? 'وصل تحضير' : 'Devis'}
                </button>
                 <button 
                  disabled={cart.length === 0}
                  onClick={handleHoldCart}
                  className="bg-card border border-border-subtle text-text-main font-black text-[9px] uppercase tracking-wider py-2 px-2 rounded-lg hover:bg-warning hover:text-white hover:border-warning transition-all flex items-center justify-center gap-1.5 disabled:opacity-30 shadow-2xs"
                >
                  <CalendarClock className="w-3.5 h-3.5" />
                  {language === 'ar' ? 'في الانتظار' : 'Attente'}
                </button>
              </div>
              <div className="flex gap-1.5">
                 <button 
                  onClick={() => {
                    setCart([]);
                    setDiscount('0');
                    setReceivedAmount('');
                    setSelectedCustomerId('');
                    setCustomerName('');
                    setCustomerSearchQuery('');
                    setMixteCash('');
                    setMixteCheck('');
                    setCheckAmount('');
                    setCheckNumber('');
                    setCheckOwner('');
                    setCheckBank('');
                    setCheckDueDate('');
                    setIsFlahActive(false);
                    setOriginalPrices({});
                  }}
                  className="bg-card border border-border-subtle text-text-secondary font-black text-[9px] uppercase tracking-wider py-2.5 px-3 rounded-lg hover:bg-danger hover:text-white hover:border-danger transition-all w-20 shadow-2xs"
                >
                  {t.clear || 'Clear'}
                </button>
                <button 
                  disabled={cart.length === 0 || ((paymentMethod === 'debt' || (paymentMethod === 'mixte' && mixteDebtVal > 0.005)) && !selectedCustomerId) || isCheckingOut}
                  onClick={handleCheckoutInitiate}
                  className="flex-1 bg-accent text-white font-black text-xs uppercase tracking-wider py-2.5 rounded-lg shadow-md shadow-accent/20 hover:shadow-accent/40 hover:-translate-y-0.5 active:translate-y-0 active:shadow-none transition-all disabled:opacity-30 disabled:grayscale disabled:translate-y-0 disabled:shadow-none"
                >
                  {t.checkout}
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Loss Warning Confirmation Modal */}
      <AnimatePresence>
        {showLossModal && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm">
            <motion.div 
              initial={{ opacity: 0, scale: 0.95 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.95 }}
              className="bg-card w-full max-w-lg rounded-3xl shadow-2xl overflow-hidden border-2 border-danger flex flex-col"
            >
              <div className="p-5 bg-danger/10 border-b border-danger/20 flex items-center gap-3">
                <div className="bg-danger text-white p-3 rounded-2xl shrink-0 shadow-md animate-pulse">
                  <ShieldAlert className="w-7 h-7" />
                </div>
                <div>
                  <h3 className="text-base font-black text-danger uppercase tracking-wider">
                    {t.lossWarningTitle || "Attention : Vente à perte !"}
                  </h3>
                  <p className="text-xs font-semibold text-text-secondary mt-0.5">
                    {t.lossWarningMsg || "Le montant de la vente est inférieur au coût d'achat des produits. Perte estimée :"}
                  </p>
                </div>
              </div>

              <div className="p-5 space-y-4">
                <div className="grid grid-cols-3 gap-2 p-3 rounded-2xl bg-bg-base/70 border border-border-subtle text-center">
                  <div>
                    <span className="block text-[9px] font-black uppercase text-text-secondary">{language === 'ar' ? 'سعر البيع' : 'Prix Vente'}</span>
                    <span className="text-sm font-black text-text-main">{formatNumber(total)} {t.currency}</span>
                  </div>
                  <div>
                    <span className="block text-[9px] font-black uppercase text-text-secondary">{language === 'ar' ? 'تكلفة الشراء' : "Coût d'Achat"}</span>
                    <span className="text-sm font-black text-text-main">{formatNumber(totalCost)} {t.currency}</span>
                  </div>
                  <div>
                    <span className="block text-[9px] font-black uppercase text-danger">{language === 'ar' ? 'الخسارة المقدرة' : 'Perte Estimée'}</span>
                    <span className="text-sm font-black text-danger">-{formatNumber(estimatedLoss)} {t.currency}</span>
                  </div>
                </div>

                {lossItems.length > 0 && (
                  <div className="space-y-2">
                    <span className="text-[10px] font-black uppercase text-text-secondary tracking-wider">
                      {t.lossWarningProducts || "Articles vendus sous le prix d'achat :"}
                    </span>
                    <div className="max-h-40 overflow-y-auto space-y-1.5 custom-scrollbar pr-1">
                      {lossItems.map(it => {
                        const prod = products.find(p => p.id === it.productId);
                        const cost = prod?.costPrice || 0;
                        const diff = (it.price - cost) * it.qty;
                        return (
                          <div key={it.productId} className="flex items-center justify-between p-2 rounded-xl bg-danger/5 border border-danger/20 text-xs">
                            <span className="font-bold text-text-main truncate max-w-[180px]">{it.name} (x{it.qty})</span>
                            <div className="flex items-center gap-3">
                              {canViewCostPrice ? (
                                <>
                                  <span className="text-[10px] text-text-secondary">Achat: {formatNumber(cost)} | Vente: {formatNumber(it.price)}</span>
                                  <span className="font-black text-danger">{formatNumber(diff)} {t.currency}</span>
                                </>
                              ) : (
                                <span className="text-[10px] text-text-secondary">Vente: {formatNumber(it.price)} {t.currency}</span>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                <p className="text-xs text-text-secondary italic">
                  {language === 'ar' 
                    ? "هل أنت متأكد من رغبتك في تسجيل هذه العملية على الرغم من الخسارة؟" 
                    : "Êtes-vous sûr de vouloir valider cette vente malgré la perte financière ?"}
                </p>
              </div>

              <div className="p-4 bg-bg-base/40 border-t border-border-subtle flex gap-3">
                <button
                  onClick={() => setShowLossModal(false)}
                  className="flex-1 py-3 rounded-xl border border-border-subtle bg-card hover:bg-bg-base text-text-main font-black text-xs uppercase tracking-wider transition-all"
                >
                  {t.cancelLossSale || "Annuler & Modifier"}
                </button>
                <button
                  onClick={() => {
                    setShowLossModal(false);
                    checkout();
                  }}
                  className="flex-1 py-3 rounded-xl bg-danger hover:bg-red-700 text-white font-black text-xs uppercase tracking-wider shadow-lg shadow-danger/20 transition-all"
                >
                  {t.confirmLossSale || "Confirmer la vente malgré la perte"}
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* Drafts Modal */}
      <AnimatePresence>
        {showDraftsModal && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40 backdrop-blur-sm">
            <motion.div 
              initial={{ opacity: 0, scale: 0.95 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.95 }}
              className="bg-card w-full max-w-2xl rounded-3xl shadow-2xl overflow-hidden border border-border-subtle flex flex-col"
            >
              <div className="p-4 border-b border-border-subtle flex justify-between items-center bg-bg-base/30">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl bg-accent/10 flex items-center justify-center">
                    <CalendarClock className="w-5 h-5 text-accent" />
                  </div>
                  <div>
                    <h2 className="text-sm font-black text-text-main uppercase tracking-widest">{language === 'ar' ? 'لوائح الانتظار' : 'En Attente'}</h2>
                  </div>
                </div>
                <button onClick={() => setShowDraftsModal(false)} className="p-2 text-text-secondary hover:text-danger hover:bg-danger/10 rounded-xl transition-all">
                  <X className="w-5 h-5" />
                </button>
              </div>
              
              <div className="p-4 max-h-[60vh] overflow-y-auto space-y-3">
                {draftSales?.length === 0 ? (
                  <div className="text-center py-10 text-text-secondary opacity-60">
                    <CalendarClock className="w-12 h-12 mx-auto mb-3 opacity-50" />
                    <p className="font-bold uppercase tracking-widest text-xs">{language === 'ar' ? 'لا توجد سلات في الانتظار' : 'Aucune attente'}</p>
                  </div>
                ) : (
                  draftSales?.map(draft => (
                    <div key={draft.id} className="flex items-center justify-between p-4 bg-bg-base border border-border-subtle rounded-2xl hover:border-accent/30 transition-all">
                      <div>
                        <div className="font-bold text-sm text-text-main">
                          {draft.customerName || (language === 'ar' ? 'زبون عابر' : 'Client Comptoir')}
                        </div>
                        <div className="text-[10px] text-text-secondary uppercase tracking-widest mt-1">
                          {new Date(draft.createdAt || Date.now()).toLocaleString(language === 'ar' ? 'ar-MA' : 'fr-FR')}
                        </div>
                      </div>
                      <div className="flex items-center gap-4">
                        <div className="font-black text-accent text-lg">
                          {formatNumber(draft.total)} <span className="text-[10px] uppercase tracking-widest">DH</span>
                        </div>
                        <div className="flex gap-2">
                          <button 
                            onClick={() => handleResumeDraft(draft)}
                            className="bg-accent text-white p-2 rounded-xl hover:bg-accent-hover transition-all"
                            title="Reprendre"
                          >
                            <ArrowUpRight className="w-4 h-4" />
                          </button>
                          <button 
                            onClick={() => handleDeleteDraft(draft.id)}
                            className="bg-danger/10 text-danger p-2 rounded-xl hover:bg-danger hover:text-white transition-all"
                            title="Supprimer"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

    </div>
  );
}

