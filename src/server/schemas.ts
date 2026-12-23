import { z } from 'zod';

const parseNumber = (val: unknown, fallback: number = 0) => {
  if (typeof val === 'number') return Number.isFinite(val) ? val : fallback;
  if (typeof val === 'string') {
    const cleaned = val.replace(',', '.').trim();
    if (!cleaned) return fallback;
    const num = parseFloat(cleaned);
    return Number.isFinite(num) ? num : fallback;
  }
  return fallback;
};

const optionalNullableNumber = z.preprocess(
  (val) => {
    if (val === undefined) return undefined;
    if (val === null || val === '') return null;
    return parseNumber(val, NaN);
  },
  z.number().finite().min(0, "Value cannot be negative").optional().nullable()
);

const normalizedPaymentMethod = z.preprocess(
  (val) => (typeof val === 'string' ? val.trim().toLowerCase() : val),
  z.enum(['cash', 'debt', 'check', 'card', 'mixte'])
);

export const productSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(200, "Name too long"),
  price: z.preprocess((val) => parseNumber(val, NaN), z.number().finite().min(0, "Price must be non-negative")),
  costPrice: z.preprocess((val) => parseNumber(val, 0), z.number().finite().min(0, "Cost price must be non-negative")).optional().default(0),
  qty: z.preprocess((val) => parseNumber(val, 0), z.number().finite().min(0, "Quantity cannot be negative")).optional().default(0),
  minStock: z.preprocess((val) => parseNumber(val, 5), z.number().finite().min(0)).optional().default(5),
  barcode: z.string().max(120).optional().nullable(),
  categoryId: z.string().max(120).optional().nullable(),
  supplier: z.string().max(200).optional().nullable(),
  supplierId: z.string().max(120).optional().nullable(),
  actor: z.string().max(120).optional().nullable(),
  isArchived: z.boolean().optional().default(false),
});

// Update schema avoids defaults that could silently overwrite omitted fields (e.g., isArchived, barcode, supplier)
export const productUpdateSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(200, "Name too long"),
  price: z.preprocess((val) => parseNumber(val, NaN), z.number().finite().min(0, "Price must be non-negative")),
  costPrice: z.preprocess((val) => (val === undefined ? undefined : parseNumber(val, NaN)), z.number().finite().min(0, "Cost price must be non-negative")).optional(),
  qty: z.preprocess((val) => (val === undefined ? undefined : parseNumber(val, NaN)), z.number().finite().min(0, "Quantity cannot be negative")).optional(),
  minStock: z.preprocess((val) => (val === undefined ? undefined : parseNumber(val, NaN)), z.number().finite().min(0)).optional(),
  barcode: z.string().max(120).optional().nullable(),
  categoryId: z.string().max(120).optional().nullable(),
  supplier: z.string().max(200).optional().nullable(),
  supplierId: z.string().max(120).optional().nullable(),
  actor: z.string().max(120).optional().nullable(),
  isArchived: z.boolean().optional(),
});

export const productAdjustSchema = z.object({
  type: z.preprocess((v) => (typeof v === 'string' ? v.trim().toLowerCase() : v), z.enum(['in', 'out'])),
  quantity: z.preprocess((val) => parseNumber(val, NaN), z.number().finite().positive("Quantity must be greater than 0")),
  reason: z.string().max(500).optional().nullable(),
  actor: z.string().max(120).optional().nullable(),
  supplierId: z.string().max(120).optional().nullable(),
  costPrice: optionalNullableNumber,
});

export const saleSchema = z.object({
  items: z.array(z.object({
    productId: z.string().min(1).max(120),
    qty: z.preprocess((val) => parseNumber(val, NaN), z.number().finite().positive("Item qty must be > 0")),
    price: z.preprocess((val) => parseNumber(val, NaN), z.number().finite().min(0, "Item price must be >= 0")),
    name: z.string().min(1).max(200),
  })).min(1, "Sale must have at least one item").max(500),
  total: z.preprocess((val) => parseNumber(val, NaN), z.number().finite().min(0)),
  subtotal: z.preprocess((val) => (val === undefined ? undefined : parseNumber(val, NaN)), z.number().finite().min(0)).optional(),
  discount: z.preprocess((val) => (val === undefined ? 0 : parseNumber(val, NaN)), z.number().finite().min(0)).optional().default(0),
  paymentMethod: normalizedPaymentMethod,
  customerId: z.string().max(120).optional().nullable(),
  customerName: z.string().max(200).optional().nullable(),
  staffId: z.string().max(120).optional().nullable(),
  checkNumber: z.string().max(120).optional().nullable(),
  checkOwner: z.string().max(200).optional().nullable(),
  checkDueDate: z.string().max(80).optional().nullable(),
  checkStatus: z.string().max(40).optional().nullable(),
  checkAmount: optionalNullableNumber,
  cashAmount: optionalNullableNumber,
  debtAmount: optionalNullableNumber,
});

export const saleDiscountSchema = z.object({
  discount: z.preprocess((val) => parseNumber(val, NaN), z.number().finite().min(0, "Discount cannot be negative")),
  staffId: z.string().max(120).optional().nullable(),
});

export const categorySchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(120),
  color: z.string().max(40).optional(),
});

export const customerSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(200),
  email: z.string().max(200).optional().nullable(),
  phone: z.string().max(60).optional().nullable(),
  address: z.string().max(400).optional().nullable(),
  debt: z.preprocess((val) => parseNumber(val, 0), z.number().finite()).optional().default(0),
  due_date: z.string().max(80).optional().nullable(),
  dueDate: z.string().max(80).optional().nullable(),
});

export const customerUpdateSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(200),
  email: z.string().max(200).optional().nullable(),
  phone: z.string().max(60).optional().nullable(),
  address: z.string().max(400).optional().nullable(),
  debt: z.preprocess((val) => (val === undefined ? undefined : parseNumber(val, NaN)), z.number().finite()).optional(),
  due_date: z.string().max(80).optional().nullable(),
  dueDate: z.string().max(80).optional().nullable(),
});

export const supplierSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(200),
  email: z.string().max(200).optional().nullable(),
  phone: z.string().max(60).optional().nullable(),
  address: z.string().max(400).optional().nullable(),
  debt: z.preprocess((val) => parseNumber(val, 0), z.number().finite()).optional().default(0),
  due_date: z.string().max(80).optional().nullable(),
  dueDate: z.string().max(80).optional().nullable(),
});

export const supplierUpdateSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(200),
  email: z.string().max(200).optional().nullable(),
  phone: z.string().max(60).optional().nullable(),
  address: z.string().max(400).optional().nullable(),
  debt: z.preprocess((val) => (val === undefined ? undefined : parseNumber(val, NaN)), z.number().finite()).optional(),
  due_date: z.string().max(80).optional().nullable(),
  dueDate: z.string().max(80).optional().nullable(),
});

const normalizedEntityPaymentMethod = z.preprocess(
  (val) => (val === undefined || val === null || val === '' ? undefined : typeof val === 'string' ? val.trim().toLowerCase() : val),
  z.enum(['cash', 'check', 'card', 'transfer', 'virement', 'bank']).optional()
);

export const paymentSchema = z.object({
  amount: z.preprocess((val) => parseNumber(val, NaN), z.number().finite().min(0.01, "Amount must be greater than 0")),
  description: z.string().max(500).optional().nullable(),
  payment_method: normalizedEntityPaymentMethod,
  paymentMethod: normalizedEntityPaymentMethod,
  check_number: z.string().max(120).optional().nullable(),
  checkNumber: z.string().max(120).optional().nullable(),
  check_due_date: z.string().max(80).optional().nullable(),
  checkDueDate: z.string().max(80).optional().nullable(),
  check_owner: z.string().max(200).optional().nullable(),
  checkOwner: z.string().max(200).optional().nullable(),
});

export const chargeSchema = z.object({
  amount: z.preprocess((val) => parseNumber(val, NaN), z.number().finite().min(0.01, "Amount must be greater than 0")),
  description: z.string().max(500).optional().nullable(),
});

export const customerReturnSchema = z.object({
  productId: z.string().min(1).max(120),
  qty: z.preprocess((val) => parseNumber(val, NaN), z.number().finite().positive("Return quantity must be > 0")),
  price: z.preprocess((val) => parseNumber(val, NaN), z.number().finite().min(0, "Return price cannot be negative")),
  action: z.preprocess((v) => (typeof v === 'string' ? v.trim().toLowerCase() : v), z.enum(['debt', 'cash'])).optional(),
  description: z.string().max(500).optional().nullable(),
  actor: z.string().max(120).optional().nullable(),
});

export const checkStatusSchema = z.object({
  status: z.preprocess(
    (v) => (typeof v === 'string' ? v.trim().toUpperCase() : v),
    z.enum(['PENDING', 'CASHED', 'REJECTED', 'BOUNCED'])
  ),
});

export const checkAmountSchema = z.object({
  amount: z.preprocess((val) => parseNumber(val, NaN), z.number().finite().min(0, "Check amount cannot be negative")),
});

export const checkDateSchema = z.object({
  date: z.union([z.string().max(80), z.null()]).optional().refine((val) => {
    if (val === undefined || val === null || val === '') return true;
    const d = new Date(val);
    return !Number.isNaN(d.getTime());
  }, "Invalid check due date"),
});

export const draftSaleSchema = z.object({
  id: z.string().max(120).optional(),
  customerId: z.string().max(120).optional().nullable(),
  customerName: z.string().max(200).optional().nullable(),
  cartData: z.union([z.string().max(200000), z.array(z.any()).max(500)]),
  discount: z.preprocess((val) => parseNumber(val, 0), z.number().finite().min(0)).optional().default(0),
  total: z.preprocess((val) => parseNumber(val, 0), z.number().finite().min(0)).optional().default(0),
});

export const settingsSchema = z.object({
  shopName: z.string().max(200).optional(),
  shopAddress: z.string().max(400).optional(),
  shopPhone: z.string().max(80).optional(),
  autoBackup: z.boolean().optional(),
  seasonalTheme: z.enum([
    'auto', 'default', 'ramadan', 'eid_fitr', 'eid_adha',
    'mawlid', 'hijri_new_year', 'new_year', 'amazigh_new_year',
    'spring', 'summer', 'autumn', 'winter', 'national'
  ]).optional(),
  seasonalEffects: z.boolean().optional(),
  seasonalInvoiceGreeting: z.boolean().optional(),
});

// Note: loginSchema intentionally does not enforce minimum password length
// so existing accounts keep working without password changes.
export const loginSchema = z.object({
  username: z.string().trim().min(1, "Username is required").max(120),
  password: z.string().min(1, "Password is required").max(256),
});

export const registerSchema = z.object({
  username: z.string().trim().min(2, "Username must be at least 2 characters").max(120),
  password: z.string().trim().min(6, "Password must be at least 6 characters").max(256),
  role: z.enum(['admin', 'manager', 'staff']).optional().default('staff'),
  permissions: z.record(z.string(), z.boolean()).optional().default({}),
});

export const changePasswordSchema = z.object({
  oldPassword: z.string().min(1, "Current password is required").max(256),
  newPassword: z.string().trim().min(6, "New password must be at least 6 characters").max(256),
});

export const updateUserSchema = z.object({
  role: z.enum(['admin', 'manager', 'staff']).optional(),
  permissions: z.record(z.string(), z.boolean()).optional(),
  password: z.string().max(256).optional(),
});
