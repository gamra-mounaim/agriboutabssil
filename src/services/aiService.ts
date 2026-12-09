import { Product, Sale } from "../types";
import { api } from "./apiService";

export interface PredictionResult {
  nextMonthTotal: number;
  confidence: number;
  recommendations: string[];
}

export const predictSales = async (
  products: Product[],
  sales: Sale[],
  settings: { currency: string; storeName: string }
): Promise<PredictionResult> => {
  return api.predictSales({
    currency: settings.currency,
    storeName: settings.storeName,
    productsCount: products.length,
    salesCount: sales.length,
  });
};
