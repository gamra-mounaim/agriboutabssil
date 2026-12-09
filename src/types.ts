export interface ProductLot {
  id: string;
  productId: string;
  qty: number;
  costPrice: number;
  supplier?: string;
  supplierId?: string;
  createdAt?: string;
}

export interface Product {
  id: string;
  name: string;
  price: number;
  costPrice: number;
  qty: number;
  minStock?: number;
  barcode?: string;
  categoryId?: string;
  supplier?: string;
  supplierId?: string;
  updatedAt?: any;
  soldQty?: number;
  lots?: ProductLot[];
  isArchived?: boolean;
}

export interface Category {
  id: string;
  name: string;
  createdAt?: any;
}

export interface SaleItem {
  productId: string;
  name: string;
  price: number;
  qty: number;
  costPrice?: number;
}

export interface DraftSale {
  id: string;
  customerId?: string;
  customerName?: string;
  cartData: string; // JSON string
  discount: number;
  paymentMethod: string;
  total: number;
  createdAt?: string;
}

export interface Sale {
  id: string;
  invoiceNumber: number;
  total: number;
  subtotal?: number;
  discount?: number;
  profit?: number;
  date: string;
  items: SaleItem[];
  createdAt: any;
  customerId?: string;
  staffId: string;
  paymentMethod?: string;
  checkNumber?: string;
  checkOwner?: string;
  checkAmount?: number;
  cashAmount?: number;
  debtAmount?: number;
}

export interface Customer {
  id: string;
  name: string;
  debt: number;
  creditLimit?: number;
  credit_limit?: number;
  email?: string;
  phone?: string;
  address?: string;
  due_date?: string;
  dueDate?: string;
  totalSpent?: number;
  totalProfit?: number;
}

export interface Supplier {
  id: string;
  name: string;
  email?: string;
  phone?: string;
  address?: string;
  debt: number;
  due_date?: string;
  dueDate?: string;
  soldValue?: number;
  stockValue?: number;
  profit?: number;
}

export interface UserProfile {
  id: string;
  email: string;
  username?: string;
  name?: string;
  role: 'admin' | 'staff' | 'manager';
  permissions?: {
    stock?: boolean;
    customers?: boolean;
    history?: boolean;
    profits?: boolean;
    viewCostPrice?: boolean;
    editStock?: boolean;
    supplierDebt?: boolean;
    financials?: boolean;
    financialsSales?: boolean;
    financialsDebts?: boolean;
    financialsProfits?: boolean;
    financialsInventory?: boolean;
    viewSupplierDebtAmount?: boolean;
    financialsRestricted?: boolean;
    financialsPaymentMethods?: boolean;
    financialsTopProducts?: boolean;
    financialsTopDebtors?: boolean;
    manageInvoices?: boolean;
    cancelInvoices?: boolean;
    damages?: boolean;
    deleteProducts?: boolean;
  };
  createdAt: any;
}

export interface Payment {
  id: string;
  customerId: string;
  customerName: string;
  amount: number;
  date: string;
  staffId: string;
  payment_method?: string;
  paymentMethod?: string;
  checkNumber?: string;
  checkOwner?: string;
  checkAmount?: number;
  cashAmount?: number;
}

export const moroccanBanks = [
  'CIH Bank',
  'Banque Populaire',
  'Attijariwafa Bank',
  'BMCE Bank',
  'Société Générale',
  'Crédit Agricole',
  'Al Barid Bank',
  'بنك آخر...'
];

export type View = 'pos' | 'inventory' | 'customers' | 'suppliers' | 'history' | 'financials' | 'users' | 'settings' | 'checks' | 'invoices' | 'damages';

export interface TransactionRecord {
  id: string;
  type: 'PAYMENT' | 'DEBT' | 'SALE' | 'CHARGE' | 'DEBT_REDUCTION';
  amount: number;
  date: string;
  description: string;
  discount?: number;
  subtotal?: number;
  profit?: number;
  invoice_number?: number;
  invoiceNumber?: number;
  payment_method?: string;
  paymentMethod?: string;
  check_number?: string;
  checkNumber?: string;
  check_owner?: string;
  checkOwner?: string;
  check_due_date?: string;
  checkDueDate?: string;
  check_status?: string;
  checkStatus?: string;
  cashAmount?: number;
  checkAmount?: number;
  debtAmount?: number;
}

export interface ActivityLog {
  id: string;
  type: 'SALE' | 'PAYMENT' | 'PRODUCT' | 'CUSTOMER' | 'STAFF' | 'STOCK' | 'CATEGORY' | 'SUPPLIER' | 'SUPPLIER_PAYMENT' | 'RETURN' | 'SETTINGS' | 'SYSTEM' | (string & {});
  action: 'create' | 'update' | 'delete' | 'login' | 'backup' | 'import' | (string & {});
  details: string;
  actorId: string;
  actorName: string;
  timestamp: string;
}

export interface CheckDoc {
  id: string;
  checkNumber: string;
  checkOwner: string;
  total: number;
  date: string;
  partyName: string;
  partyRole: 'customer' | 'supplier';
  type: 'sale' | 'payment' | 'supplier_payment';
  checkStatus?: string;
  status?: string;
  checkDueDate?: string;
}

export interface Notification {
  id: string;
  type: 'STOCK' | 'DEBT' | 'SYSTEM';
  title: string;
  message: string;
  isRead: number;
  createdAt: string;
}
