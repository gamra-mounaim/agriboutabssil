import { useAuthStore } from '../store/useStore';

const API_URL = '/api';

const handleResponse = async (response: Response) => {
  const contentType = response.headers.get("content-type");
  if (!response.ok) {
    let errorData;
    if (contentType && contentType.includes("application/json")) {
      errorData = await response.json();
    } else {
      errorData = { message: await response.text() };
    }

    if (response.status === 401) {
      localStorage.removeItem('pos_user');
      window.dispatchEvent(new CustomEvent('force_logout'));
    }

    throw new Error(errorData.message || `HTTP error! status: ${response.status}`);
  }
  if (contentType && contentType.includes("application/json")) {
    return response.json();
  }
  // If not JSON but OK, could be text
  return response.text();
};

const getAuthHeaders = () => {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  try {
    const stored = localStorage.getItem('pos_user');
    if (stored && stored !== 'undefined') {
      const u = JSON.parse(stored);
      if (u.token) {
        headers['Authorization'] = `Bearer ${u.token}`;
      }
    }
  } catch (e) {
    console.warn("Failed to get auth headers", e);
  }
  return headers;
};

const post = async (url: string, data: any) => handleResponse(await fetch(url, {
  method: 'POST',
  headers: getAuthHeaders(),
  body: JSON.stringify(data)
}));

const put = async (url: string, data: any) => handleResponse(await fetch(url, {
  method: 'PUT',
  headers: getAuthHeaders(),
  body: JSON.stringify(data)
}));

const get = async (url: string) => handleResponse(await fetch(url, {
  method: 'GET',
  headers: getAuthHeaders()
}));

const del = async (url: string) => handleResponse(await fetch(url, { 
  method: 'DELETE',
  headers: getAuthHeaders()
}));

export const api = {
  // Auth
  login: async (username, password) => post(`${API_URL}/auth/login`, { username, password }),
  verifySession: async (userId, sessionVersion) => post(`${API_URL}/auth/verify`, { userId, sessionVersion }),
  logoutAllDevices: async (userId) => post(`${API_URL}/auth/logout-all`, { userId }),
  changePassword: async (oldPassword, newPassword) => post(`${API_URL}/auth/change-password`, { oldPassword, newPassword }),

  // Draft Sales
  getDraftSales: async () => get(`${API_URL}/draft-sales`),
  saveDraftSale: async (draft: any) => post(`${API_URL}/draft-sales`, draft),
  deleteDraftSale: async (id: string) => del(`${API_URL}/draft-sales/${id}`),


  // Products
  getProducts: async (page?: number, limit?: number, search?: string) => {
    let url = `${API_URL}/products`;
    if (page) {
      url += `?page=${page}&limit=${limit || 50}`;
      if (search) url += `&search=${encodeURIComponent(search)}`;
    }
    return get(url);
  },
  addProduct: async (product) => post(`${API_URL}/products`, product),
  updateProduct: async (id, product) => put(`${API_URL}/products/${id}`, product),
  adjustStock: async (id, data) => post(`${API_URL}/products/${id}/adjust`, data),
  deleteProduct: async (id) => del(`${API_URL}/products/${id}`),
  getProductHistory: async (id) => get(`${API_URL}/products/${id}/history`),
  archiveProduct: async (id: string, isArchived: boolean = true) => put(`${API_URL}/products/${id}/archive`, { isArchived }),

  // Categories
  getCategories: async () => get(`${API_URL}/categories`),
  addCategory: async (name) => post(`${API_URL}/categories`, { name }),
  deleteCategory: async (id) => del(`${API_URL}/categories/${id}`),

  // Customers
  getCustomers: async (page?: number, limit?: number, search?: string) => {
    let url = `${API_URL}/customers`;
    if (page) {
      url += `?page=${page}&limit=${limit || 50}`;
      if (search) url += `&search=${encodeURIComponent(search)}`;
    }
    return get(url);
  },
  addCustomer: async (customer) => post(`${API_URL}/customers`, customer),
  updateCustomer: async (id, customer) => put(`${API_URL}/customers/${id}`, customer),
  deleteCustomer: async (id) => del(`${API_URL}/customers/${id}`),

  // Users
  getUsers: async () => get(`${API_URL}/users`),
  register: async (username, password, role, permissions) => post(`${API_URL}/auth/register`, { username, password, role, permissions }),
  updateUser: async (id, data) => put(`${API_URL}/users/${id}`, data),
  deleteUser: async (id) => del(`${API_URL}/users/${id}`),

  // Debt/Payments
  getPayments: async () => get(`${API_URL}/payments`),
  addPayment: async (customerId, paymentData) => post(`${API_URL}/customers/${customerId}/payment`, paymentData),
  addCharge: async (customerId, amount, description) => post(`${API_URL}/customers/${customerId}/charge`, { amount, description }),
  getCustomerHistory: async (customerId) => get(`${API_URL}/customers/${customerId}/history`),
  getCustomerPurchasedProducts: async (customerId: string) => get(`${API_URL}/customers/${customerId}/purchased-products`),
  returnProduct: async (customerId, returnData) => post(`${API_URL}/customers/${customerId}/return`, returnData),
  
  // Suppliers
  getSuppliers: async () => get(`${API_URL}/suppliers`),
  addSupplier: async (supplier) => post(`${API_URL}/suppliers`, supplier),
  updateSupplier: async (id, supplier) => put(`${API_URL}/suppliers/${id}`, supplier),
  deleteSupplier: async (id) => del(`${API_URL}/suppliers/${id}`),
  addSupplierPayment: async (supplierId, paymentData) => post(`${API_URL}/suppliers/${supplierId}/payment`, paymentData),
  addSupplierCharge: async (supplierId, amount, description) => post(`${API_URL}/suppliers/${supplierId}/charge`, { amount, description }),
  getSupplierHistory: async (supplierId) => get(`${API_URL}/suppliers/${supplierId}/history`),

  // Sales
  getSales: async (
    page?: number,
    limit?: number,
    search?: string,
    filters?: { startDate?: string; endDate?: string; paymentMethod?: string }
  ) => {
    let url = `${API_URL}/sales`;
    if (page) {
      const params = new URLSearchParams();
      params.set('page', String(page));
      params.set('limit', String(limit || 50));
      if (search) params.set('search', search);
      if (filters?.startDate) params.set('startDate', filters.startDate);
      if (filters?.endDate) params.set('endDate', filters.endDate);
      if (filters?.paymentMethod && filters.paymentMethod !== 'all') params.set('paymentMethod', filters.paymentMethod);
      url += `?${params.toString()}`;
    }
    return get(url);
  },
  // AI Prediction (server-side proxy)
  predictSales: async (payload: { currency: string; storeName: string; productsCount?: number; salesCount?: number }) =>
    post(`${API_URL}/ai/predict`, payload),
  getSaleItems: async (id) => get(`${API_URL}/sales/${id}/items`),
  getChecks: async () => get(`${API_URL}/checks`),
  updateCheckStatus: async (type: string, id: string, status: string) => put(`${API_URL}/checks/${type}/${id}/status`, { status }),
  updateCheckDate: async (type: string, id: string, date: string) => put(`${API_URL}/checks/${type}/${id}/date`, { date }),
  updateCheckAmount: async (type: string, id: string, amount: number) => put(`${API_URL}/checks/${type}/${id}/amount`, { amount }),
  createSale: async (sale) => post(`${API_URL}/sales`, sale),
  deleteSale: async (id) => del(`${API_URL}/sales/${id}`),
  updateSaleDiscount: async (id: string, discount: number, staffId: string) => put(`${API_URL}/sales/${id}/discount`, { discount, staffId }),

  // Dashboard
  getDashboardStats: async () => get(`${API_URL}/dashboard/stats`),
  getDamagesReport: async () => get(`${API_URL}/reports/damages`),
  deleteDamage: async (id: string | number) => del(`${API_URL}/damages/${id}`),

  // Financial Reports Archive (Monthly & Yearly)
  getFinancialReportsArchive: async () => get(`${API_URL}/reports/archive`),
  generateArchiveReport: async (periodType: 'monthly' | 'yearly', year: number, month?: number) =>
    post(`${API_URL}/reports/archive/generate`, { periodType, year, month }),
  updateArchiveReportNotes: async (id: string, notes: string) =>
    put(`${API_URL}/reports/archive/${encodeURIComponent(id)}/notes`, { notes }),

  // Stats
  getStats: async () => get(`${API_URL}/stats`),

  // Activity Logs
  getActivityLogs: async (page?: number, limit?: number, userId?: string) => {
    let url = `${API_URL}/activity`;
    const params = new URLSearchParams();
    if (page) params.append('page', page.toString());
    if (limit) params.append('limit', limit.toString());
    if (userId) params.append('userId', userId);
    const queryString = params.toString();
    if (queryString) url += `?${queryString}`;
    return get(url);
  },
  
  // Google Drive Backup
  getGoogleAuthUrl: async () => get(`${API_URL}/auth/google/url`),
  getGoogleDriveStatus: async () => get(`${API_URL}/backup/drive/status`),
  backupToGoogleDrive: async () => post(`${API_URL}/backup/drive/upload`, {}),
  sendBackupEmail: async () => post(`${API_URL}/backup/email/send`, {}),

  // Communications
  sendEmail: async (data) => post(`${API_URL}/send-email`, data),
  sendWhatsApp: async (data) => post(`${API_URL}/send-whatsapp`, data),
  
  // Backup
  getBackup: async () => get(`${API_URL}/backup`),
  getLatestBackup: async () => get(`${API_URL}/backup/latest`),
  exportBackup: async () => get(`${API_URL}/backup/export`),
  importBackup: async (data: any) => post(`${API_URL}/backup/import`, { data }),
  
  // Notifications
  getNotifications: async () => get(`${API_URL}/notifications`),
  markNotificationRead: async (id) => post(`${API_URL}/notifications/${id}/read`, {}),
  markAllNotificationsRead: async () => post(`${API_URL}/notifications/read-all`, {}),
  
  // Settings & Seasonal Theme
  getPublicTheme: async () => get(`${API_URL}/theme/public`),
  getSettings: async () => get(`${API_URL}/settings`),
  updateSettings: async (settings) => post(`${API_URL}/settings`, settings)
};
