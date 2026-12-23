import { jsPDF } from 'jspdf';

export const formatNumber = (val: any) => {
  if (val === undefined || val === null) return '0';
  const num = typeof val === 'number' ? val : parseFloat(val);
  if (isNaN(num)) return '0';
  const rounded = Math.round(num * 100) / 100;
  const parts = rounded.toString().split('.');
  parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  return parts.join('.');
};
import autoTable from 'jspdf-autotable';
import { SHOP_DETAILS } from '../constants';
import { resolveSeasonalTheme, SEASONAL_THEMES } from '../utils/seasonalTheme';
import { translations } from '../translations';

interface InvoiceItem {
  name: string;
  qty: number;
  price: number;
}

interface InvoiceData {
  saleId: string;
  invoiceNumber?: number;
  date: string;
  items: InvoiceItem[];
  total: number;
  subtotal?: number;
  discount?: number;
  clientName?: string;
  clientPhone?: string;
  clientAddress?: string;
  staffName?: string;
  paymentMethod?: string;
  paymentStatus?: 'PAID' | 'CREDIT' | 'PARTIAL';
  notes?: string;
  checkNumber?: string;
  checkOwner?: string;
  checkAmount?: number;
  cashAmount?: number;
  debtAmount?: number;
}

// Helper to render text (especially Arabic) to a high-quality data URL via canvas
const renderTextToImg = (text: string, options: { size: number, bold?: boolean, color?: string, align?: string }): string => {
  const safeText = String(text ?? '');
  if (!safeText.trim()) return '';
  const { size, bold = false, color = '#1a1a1a' } = options;
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';

  // Use a scale factor for higher resolution
  const scale = 4;
  const fontSize = size * scale;
  const fontSpec = `${bold ? 'bold' : 'normal'} ${fontSize}px "Inter", "Segoe UI", "Tahoma", "Arial", sans-serif`;
  const isArabicText = containsArabic(safeText);
  
  ctx.font = fontSpec;
  if (isArabicText && 'direction' in ctx) {
    (ctx as any).direction = 'rtl';
  }
  
  const metrics = ctx.measureText(safeText);
  const padding = 10;
  canvas.width = Math.max(1, Math.ceil(metrics.width + padding));
  canvas.height = Math.max(1, Math.ceil(fontSize * 1.5));

  // Re-set font/direction after canvas resize
  ctx.font = fontSpec;
  if (isArabicText && 'direction' in ctx) {
    (ctx as any).direction = 'rtl';
  }
  ctx.fillStyle = color;
  ctx.textBaseline = 'middle';
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.textAlign = isArabicText ? 'right' : 'left';
  ctx.fillText(safeText, isArabicText ? canvas.width - padding / 2 : padding / 2, canvas.height / 2);
  
  return canvas.toDataURL('image/png');
};

const containsArabic = (text: string) => /[\u0600-\u06FF]/.test(text);

const prepareArabicCell = (data: any) => {
  if (data.cell.text && data.cell.text.length > 0) {
    const text = data.cell.text.join(' ');
    if (containsArabic(text)) {
      data.cell.rawArabicText = text;
      data.cell.text = []; // Clear text so autoTable doesn't render it garbled
    }
  }
};

const drawArabicCell = (doc: jsPDF, data: any, color?: string) => {
  if (data.cell.rawArabicText) {
    const textColor = color || (data.section === 'head' ? '#ffffff' : '#1a1a1a');
    const imgData = renderTextToImg(data.cell.rawArabicText, { 
      size: data.cell.styles.fontSize || 9, 
      bold: data.cell.styles.fontStyle === 'bold', 
      color: textColor 
    });
    if (!imgData) return;
    const imgProps = (doc as any).getImageProperties(imgData);
    if (!imgProps?.width || !imgProps?.height) return;
    const padding = 2;
    const cellW = data.cell.width - padding * 2;
    const cellH = data.cell.height - padding * 2;
    
    let finalH = cellH;
    let finalW = (imgProps.width * finalH) / imgProps.height;
    
    if (finalW > cellW) {
      finalW = cellW;
      finalH = (imgProps.height * finalW) / imgProps.width;
    }

    const x = data.cell.x + (data.cell.width - finalW) / 2;
    const y = data.cell.y + (data.cell.height - finalH) / 2;
    
    doc.addImage(imgData, 'PNG', x, y, finalW, finalH);
  }
};

export const generateInvoicePDF = (data: InvoiceData, language: string = 'en', settings?: any, isProforma: boolean = false) => {
  const doc = new jsPDF('p', 'mm', 'a4');
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 15;

  // Header Left: Official Shop Logo & Coordinates
  const shopName = settings?.shopName || settings?.shop_name || SHOP_DETAILS.name || 'AGRI BOUTABSSIL';
  const shopAddress = settings?.shopAddress || settings?.shop_address || SHOP_DETAILS.address || '15, Avenue des FAR, Quartier Industriel, Agadir, Maroc';
  const shopPhone = settings?.shopPhone || settings?.shop_phone || SHOP_DETAILS.phone || '05 28 84 12 34';
  const shopEmail = settings?.shopEmail || settings?.shop_email || SHOP_DETAILS.email || 'contact@agriboutabssil.ma';

  let addressY = 32;
  if (SHOP_DETAILS.logo) {
    try {
      // Official logo has aspect ratio 170/75 = ~2.27
      const logoW = 38;
      const logoH = 16.75;
      doc.addImage(SHOP_DETAILS.logo, 'PNG', margin, 11, logoW, logoH);
      addressY = 32;
    } catch {
      try {
        doc.addImage(SHOP_DETAILS.logo, 'JPEG', margin, 11, 38, 16.75);
        addressY = 32;
      } catch (e) {
        doc.setFontSize(16);
        doc.setFont('helvetica', 'bold');
        doc.setTextColor(22, 101, 52);
        doc.text(shopName, margin, 19);
        addressY = 25;
      }
    }
  } else {
    doc.setFontSize(16);
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(22, 101, 52);
    doc.text(shopName, margin, 19);
    addressY = 25;
  }

  doc.setFontSize(8);
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(71, 85, 105);
  doc.text(shopAddress, margin, addressY);
  doc.text(`Tél: ${shopPhone}`, margin, addressY + 4.5);
  doc.text(`Email: ${shopEmail}`, margin, addressY + 9);

  // Header Right: Document Title & Numbers
  const docTitle = isProforma ? 'BON DE PRÉPARATION' : 'FACTURE';
  doc.setFontSize(20);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(15, 23, 42);
  doc.text(docTitle, pageWidth - margin, 19, { align: 'right' });

  const safeSaleId = String(data.saleId || '00000000').slice(0, 8).toUpperCase();
  const invoiceNum = isProforma
    ? (data.invoiceNumber ? `DEV-${data.invoiceNumber}` : safeSaleId)
    : (data.invoiceNumber ? `INV-${data.invoiceNumber.toString().padStart(5, '0')}` : safeSaleId);

  doc.setFontSize(9);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(51, 65, 85);
  doc.text(`N° Facture: ${invoiceNum}`, pageWidth - margin, 26, { align: 'right' });

  const parsedInvoiceDate = data.date ? new Date(data.date) : new Date();
  const invoiceDate = Number.isNaN(parsedInvoiceDate.getTime()) ? new Date() : parsedInvoiceDate;
  const dateStr = invoiceDate.toLocaleDateString('fr-FR', { day: '2-digit', month: 'long', year: 'numeric' });
  doc.setFontSize(8.5);
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(100, 116, 139);
  doc.text(`Date: ${dateStr}`, pageWidth - margin, 31, { align: 'right' });

  // Client Information Card (Right aligned underneath date/invoice number)
  const walkingCustomers = [
    translations.en.walkingCustomer,
    translations.fr.walkingCustomer,
    translations.ar.walkingCustomer,
    'Client Passager'
  ];

  const hasClient = data.clientName && data.clientName.trim() !== '' && !walkingCustomers.includes(data.clientName);
  const clientDisplayName = hasClient ? data.clientName! : 'Client Passager';
  const clientPhone = data.clientPhone && data.clientPhone.trim() !== '' ? data.clientPhone : null;
  const clientAddress = data.clientAddress && data.clientAddress.trim() !== '' ? data.clientAddress : null;

  const clientBoxW = 90;
  const clientBoxX = pageWidth - margin - clientBoxW;
  const clientBoxY = 38;
  
  let clientBoxH = 18;
  if (clientAddress) clientBoxH += 5;
  if (clientPhone) clientBoxH += 6;

  // Background Box
  doc.setFillColor(248, 250, 252);
  doc.setDrawColor(226, 232, 240);
  doc.roundedRect(clientBoxX, clientBoxY, clientBoxW, clientBoxH, 2.5, 2.5, 'FD');

  let currentClientTextY = clientBoxY + 5.5;

  // Client Name Row
  doc.setFontSize(8.5);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(71, 85, 105);
  doc.text('Client: ', clientBoxX + 4, currentClientTextY);

  if (containsArabic(clientDisplayName)) {
    const clientImg = renderTextToImg(clientDisplayName, { size: 10, bold: true, color: '#0f172a' });
    const clientImgProps = (doc as any).getImageProperties(clientImg);
    const imgH = 4;
    const imgW = Math.min((clientImgProps.width * imgH) / clientImgProps.height, clientBoxW - 22);
    doc.addImage(clientImg, 'PNG', clientBoxX + 16, currentClientTextY - 3.2, imgW, imgH);
  } else {
    doc.setFontSize(9.5);
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(15, 23, 42);
    doc.text(clientDisplayName, clientBoxX + 16, currentClientTextY);
  }

  // Client Address Row (if available)
  if (clientAddress) {
    currentClientTextY += 5;
    doc.setFontSize(8);
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(100, 116, 139);
    doc.text(`Adresse: ${clientAddress}`, clientBoxX + 4, currentClientTextY);
  }

  // Client Phone Row (Prominent)
  if (clientPhone) {
    currentClientTextY += 6;
    doc.setFontSize(9);
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(15, 23, 42);
    doc.text(`Tél Client: ${clientPhone}`, clientBoxX + 4, currentClientTextY);
  }

  const tableStartY = Math.max(clientBoxY + clientBoxH + 6, 66);

  // Products Table (Structured Grid with light sage green / slate header)
  autoTable(doc, {
    startY: tableStartY,
    head: [['Désignation', 'Qté', 'Prix Unitaire DH', 'Total DH']],
    body: data.items.map(item => [
      item.name,
      item.qty.toString(),
      formatNumber(item.price),
      formatNumber(item.qty * item.price)
    ]),
    theme: 'grid',
    headStyles: {
      fillColor: [216, 235, 224], // Elegant light sage green
      textColor: [15, 23, 42],     // Crisp dark slate
      halign: 'left',
      fontStyle: 'bold',
      fontSize: 9,
      lineWidth: 0.25,
      lineColor: [180, 205, 195]
    },
    styles: {
      fontSize: 8.5,
      cellPadding: 4.5,
      textColor: [15, 23, 42],
      lineWidth: 0.15,
      lineColor: [203, 213, 225],
      valign: 'middle'
    },
    columnStyles: {
      0: { cellWidth: 'auto', fontStyle: 'normal' },
      1: { cellWidth: 20, halign: 'center', fontStyle: 'bold' },
      2: { cellWidth: 35, halign: 'right', fontStyle: 'normal' },
      3: { cellWidth: 35, halign: 'right', fontStyle: 'bold' }
    },
    didParseCell: (hookData) => {
      prepareArabicCell(hookData);
    },
    didDrawCell: (hookData) => {
      drawArabicCell(doc, hookData);
    },
    margin: { left: margin, right: margin, bottom: 28 }
  });

  let finalY = (doc as any).lastAutoTable.finalY + 6;

  // Calculate sum of line items to safely auto-detect discount if missing or zero
  const calculatedItemsTotal = (data.items || []).reduce(
    (sum, item) => sum + (Number(item.price || 0) * Number(item.qty || 0)), 
    0
  );
  
  let discountVal = (data.discount !== undefined && data.discount !== null) ? Number(data.discount) : 0;
  
  // If discount was not passed or 0, but items sum exceeds the net total, infer the discount
  if (discountVal <= 0 && calculatedItemsTotal > Number(data.total || 0) + 0.05) {
    discountVal = Math.round((calculatedItemsTotal - Number(data.total || 0)) * 100) / 100;
  }

  const subtotalVal = (data.subtotal !== undefined && data.subtotal !== null && Number(data.subtotal) > 0)
    ? Number(data.subtotal)
    : (discountVal > 0 ? (Number(data.total || 0) + discountVal) : (calculatedItemsTotal || Number(data.total || 0)));

  // Avoid overflow into footer
  if (finalY + (discountVal > 0 ? 36 : 22) > pageHeight - 26) {
    doc.addPage();
    finalY = 20;
  }

  // Totals Area (Right Aligned)
  const totalsBoxW = 76;
  const totalsBoxX = pageWidth - margin - totalsBoxW;

  if (discountVal > 0) {
    // Has Remise
    const boxHeight = 27;
    doc.setFillColor(248, 250, 252);
    doc.setDrawColor(203, 213, 225);
    doc.roundedRect(totalsBoxX, finalY, totalsBoxW, boxHeight, 2, 2, 'FD');

    // Subtotal Row
    doc.setFontSize(8.5);
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(100, 116, 139);
    doc.text('Sous-Total:', totalsBoxX + 4, finalY + 6.5);
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(30, 41, 59);
    doc.text(`${formatNumber(subtotalVal)} DH`, pageWidth - margin - 4, finalY + 6.5, { align: 'right' });

    // Discount Row
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(100, 116, 139);
    doc.text('Remise:', totalsBoxX + 4, finalY + 12.5);
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(220, 38, 38);
    doc.text(`-${formatNumber(discountVal)} DH`, pageWidth - margin - 4, finalY + 12.5, { align: 'right' });

    // Divider
    doc.setDrawColor(226, 232, 240);
    doc.setLineWidth(0.3);
    doc.line(totalsBoxX + 4, finalY + 15.5, pageWidth - margin - 4, finalY + 15.5);

    // Total Net Row (highlighted sage green background)
    doc.setFillColor(216, 235, 224);
    doc.roundedRect(totalsBoxX + 2, finalY + 17.5, totalsBoxW - 4, 7.5, 1.5, 1.5, 'F');

    doc.setFontSize(8.5);
    doc.setTextColor(15, 23, 42);
    doc.setFont('helvetica', 'bold');
    doc.text('TOTAL NET À PAYER (DH):', totalsBoxX + 4, finalY + 22.5);

    doc.setFontSize(10.5);
    doc.text(`${formatNumber(data.total)} DH`, pageWidth - margin - 4, finalY + 22.5, { align: 'right' });
  } else {
    // No Remise: Single clean box with soft sage tint
    const boxHeight = 14;
    doc.setFillColor(216, 235, 224);
    doc.setDrawColor(180, 205, 195);
    doc.roundedRect(totalsBoxX, finalY, totalsBoxW, boxHeight, 2, 2, 'FD');

    doc.setFontSize(8.5);
    doc.setTextColor(15, 23, 42);
    doc.setFont('helvetica', 'bold');
    doc.text('TOTAL NET À PAYER (DH):', totalsBoxX + 4, finalY + 9);

    doc.setFontSize(11);
    doc.setTextColor(15, 23, 42);
    doc.text(`${formatNumber(data.total)} DH`, pageWidth - margin - 4, finalY + 9, { align: 'right' });
  }

  // Payment details / Mixed & partial check breakdown (never ignore cashAmount!)
  let payY = finalY + (discountVal > 0 ? 32 : 18);
  const cashPaid = Number(data.cashAmount || 0);
  const checkPaid = Number(data.checkAmount || 0);
  const totalNet = Number(data.total || 0);
  const remainingCredit =
    data.debtAmount !== undefined && data.debtAmount !== null
      ? Math.max(0, Number(data.debtAmount))
      : Math.max(0, Math.round((totalNet - cashPaid - checkPaid) * 100) / 100);

  const isMixte = String(data.paymentMethod || '').toUpperCase() === 'MIXTE';
  const isPartialCheck = String(data.paymentMethod || '').toUpperCase() === 'CHECK' && checkPaid > 0 && checkPaid < totalNet;

  if (isMixte || isPartialCheck) {
    if (cashPaid > 0) {
      doc.setFontSize(8);
      doc.setTextColor(100, 116, 139);
      doc.setFont('helvetica', 'normal');
      doc.text('Payé en espèces:', totalsBoxX + 4, payY);
      doc.setFont('helvetica', 'bold');
      doc.setTextColor(30, 41, 59);
      doc.text(`${formatNumber(cashPaid)} DH`, pageWidth - margin - 4, payY, { align: 'right' });
      payY += 5;
    }
    if (checkPaid > 0) {
      doc.setFontSize(8);
      doc.setTextColor(100, 116, 139);
      doc.setFont('helvetica', 'normal');
      doc.text('Payé par chèque:', totalsBoxX + 4, payY);
      doc.setFont('helvetica', 'bold');
      doc.setTextColor(30, 41, 59);
      doc.text(`${formatNumber(checkPaid)} DH`, pageWidth - margin - 4, payY, { align: 'right' });
      payY += 5;
    }
    if (remainingCredit > 0.005) {
      doc.setFontSize(8);
      doc.setFont('helvetica', 'normal');
      doc.setTextColor(100, 116, 139);
      doc.text('Reste à payer (Crédit):', totalsBoxX + 4, payY);
      doc.setFont('helvetica', 'bold');
      doc.setTextColor(220, 38, 38);
      doc.text(`${formatNumber(remainingCredit)} DH`, pageWidth - margin - 4, payY, { align: 'right' });
    }
  }

  // Payment method and staff on the bottom-left opposite totals
  if (data.paymentMethod) {
    doc.setFontSize(8);
    doc.setTextColor(100, 116, 139);
    doc.setFont('helvetica', 'normal');
    const paymentLabel = data.paymentMethod === 'MIXTE' 
      ? `Mode de règlement: MIXTE (Esp: ${data.cashAmount || 0} DH | Chq: ${data.checkAmount || 0} DH | Crédit: ${data.debtAmount || 0} DH)`
      : `Mode de règlement: ${data.paymentMethod}`;
    doc.text(paymentLabel, margin, finalY + 6);
    if (data.staffName) {
      doc.text(`Vendeur: ${data.staffName}`, margin, finalY + 11);
    }
  }

  // Footer on all pages (No signature/cachet, elegant business activities message)
  const totalPages = (doc.internal as any).getNumberOfPages ? (doc.internal as any).getNumberOfPages() : 1;
  for (let i = 1; i <= totalPages; i++) {
    doc.setPage(i);

    // Subtle divider line
    doc.setDrawColor(226, 232, 240);
    doc.setLineWidth(0.4);
    doc.line(margin, pageHeight - 20, pageWidth - margin, pageHeight - 20);

    // Line 1: Business activities description
    doc.setFontSize(8);
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(51, 65, 85);
    doc.text(
      "Vente de Matériel d'Irrigation • Pompage Solaire • Fertilisants & Équipements Agricoles",
      pageWidth / 2,
      pageHeight - 14,
      { align: 'center' }
    );

    // Line 2: Professional appreciation (or active seasonal/Eid/Ramadan greeting when enabled)
    const activeSeasonalId = resolveSeasonalTheme(settings?.seasonalTheme ?? settings?.seasonal_theme);
    const seasonalInvoiceGreetingEnabled = (settings?.seasonalInvoiceGreeting ?? settings?.seasonal_invoice_greeting) !== false;
    const seasonalFooterLine = seasonalInvoiceGreetingEnabled ? SEASONAL_THEMES[activeSeasonalId]?.invoiceGreeting : null;

    doc.setFontSize(7.5);
    doc.setFont('helvetica', 'italic');
    doc.setTextColor(seasonalFooterLine ? 180 : 100, seasonalFooterLine ? 83 : 116, seasonalFooterLine ? 9 : 139);
    doc.text(
      seasonalFooterLine || "Merci pour votre confiance ! AGRI BOUTABSSIL, votre partenaire pour l'excellence agricole.",
      pageWidth / 2,
      pageHeight - 9,
      { align: 'center' }
    );

    // Page counter if multi-page
    if (totalPages > 1) {
      doc.setFontSize(7);
      doc.setFont('helvetica', 'normal');
      doc.setTextColor(148, 163, 184);
      doc.text(`Page ${i}/${totalPages}`, pageWidth - margin, pageHeight - 5, { align: 'right' });
    }
  }

  const prefix = isProforma ? 'Bon_Preparation' : 'Facture';
  const fileName = `${prefix}_${data.saleId.slice(0, 8)}.pdf`;
  doc.save(fileName);
};

interface ReportData {
  entityName: string;
  remainingDebt: number;
  transactions: { 
    type: 'DEBT' | 'PAYMENT' | 'DEBT_REDUCTION' | 'RETURN' | string; 
    amount: number; 
    date: string; 
    description: string;
    items?: { name: string; qty: number; price: number }[];
  }[];
  period?: string;
  type?: string;
}

export const generateStatementPDF = (data: ReportData, language: string = 'en', settings?: any) => {
  // Always force French for statements
  const t = translations.fr;
  const isAr = false;
  const partyRole = (data as any).type || 'customer';
  
  const doc = new jsPDF('p', 'mm', 'a4');
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 20;

  // Header Area
  doc.setFillColor(248, 250, 252);
  doc.rect(0, 0, pageWidth, 55, 'F');

  // Brand Name & Logo
  try {
    if (SHOP_DETAILS.logo) {
      try {
        doc.addImage(SHOP_DETAILS.logo, 'PNG', margin, 12, 18, 18);
      } catch (err) {
        doc.addImage(SHOP_DETAILS.logo, 'JPEG', margin, 12, 18, 18);
      }
    }
  } catch (e) {
    console.error('Error adding logo to PDF:', e);
  }

  const shopName = settings?.shopName || settings?.shop_name || SHOP_DETAILS.name || 'AGRI BOUTABSSIL';
  doc.setFontSize(20);
  doc.setTextColor(30, 41, 59);
  doc.setFont('helvetica', 'bold');
  doc.text(shopName, margin + 22, 22);
  doc.setFontSize(9);
  doc.setTextColor(100, 116, 139);
  doc.setFont('helvetica', 'normal');
  doc.text('RELEVÉ DE COMPTE', margin + 22, 28);

  // Shop Info (Right)
  doc.setFontSize(9);
  doc.text(settings?.shopAddress || settings?.shop_address || SHOP_DETAILS.address || 'votre adresse ici', pageWidth - margin, 15, { align: 'right' });
  doc.text(`Tél: ${settings?.shopPhone || settings?.shop_phone || SHOP_DETAILS.phone || '06 00 00 00 00'}`, pageWidth - margin, 20, { align: 'right' });

  // Date & Time
  const now = new Date();
  const dateStr = now.toLocaleDateString('fr-FR');
  const timeStr = now.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  doc.setFontSize(9);
  doc.text(`Généré le: ${dateStr}`, pageWidth - margin, 25, { align: 'right' });
  doc.text(`Heure: ${timeStr}`, pageWidth - margin, 30, { align: 'right' });

  let currentY = 75;

  // Entity Info
  doc.setFontSize(10);
  doc.setTextColor(148, 163, 184);
  doc.text(partyRole === 'customer' ? 'NOM DU CLIENT:' : 'NOM DU FOURNISSEUR:', margin, currentY);
  doc.setFontSize(14);
  doc.setTextColor(30, 41, 59);
  doc.setFont('helvetica', 'bold');
  const safeEntityName = String(data.entityName || 'Client');
  if (containsArabic(safeEntityName)) {
    const nameImg = renderTextToImg(safeEntityName, { size: 12, bold: true, color: '#1e293b' });
    if (nameImg) {
      const nProps = (doc as any).getImageProperties(nameImg);
      if (nProps?.height) {
        const h = 6;
        const w = Math.min(90, (nProps.width * h) / nProps.height);
        doc.addImage(nameImg, 'PNG', margin, currentY + 3, w, h);
      }
    }
  } else {
    doc.text(safeEntityName, margin, currentY + 8);
  }

  // Remaining Debt
  const balanceX = pageWidth - margin - 60;
  doc.setFillColor(254, 242, 242);
  doc.roundedRect(balanceX, currentY - 5, 60, 25, 2, 2, 'F');
  doc.setFontSize(9);
  doc.setTextColor(153, 27, 27);
  doc.text('SOLDE DUE:', balanceX + 30, currentY + 5, { align: 'center' });
  doc.setFontSize(14);
  doc.text(`${Number(data.remainingDebt || 0).toFixed(2)} DH`, balanceX + 30, currentY + 15, { align: 'center' });

  currentY += 35;

  // Table
  autoTable(doc, {
    startY: currentY,
    head: [['Date', 'Description', 'Montant']],
    body: (data.transactions || []).map(t => {
      const dt = t.date ? new Date(t.date) : null;
      const dtStr = dt && !Number.isNaN(dt.getTime()) ? dt.toLocaleDateString('fr-FR') : '-';
      return [
        dtStr,
        String(t.description || ''),
        `${t.type === 'PAYMENT' || t.type === 'DEBT_REDUCTION' ? '-' : '+'}${Number(t.amount || 0).toFixed(2)} DH`
      ];
    }),
    theme: 'grid',
    headStyles: { fillColor: [71, 85, 105], textColor: 255 },
    styles: { fontSize: 8, cellPadding: 3 },
    columnStyles: { 
      0: { cellWidth: 30, halign: 'center' },
      2: { cellWidth: 40, halign: 'right' } 
    },
    didParseCell: (cellData: any) => prepareArabicCell(cellData),
    didDrawCell: (cellData: any) => drawArabicCell(doc, cellData)
  });

  // Footer
  doc.setFontSize(8);
  doc.setTextColor(148, 163, 184);
  doc.text(`${shopName} - ${SHOP_DETAILS.tagline || 'SOLUTIONS AGRICOLES & INDUSTRIELLES'}`, pageWidth / 2, pageHeight - 15, { align: 'center' });

  const filename = `${partyRole}_Releve_${safeEntityName.replace(/\s+/g, '_')}.pdf`;
  doc.save(filename);
  return { doc, filename };
};


interface GlobalReportData {
  customers: { name: string; debt: number; phone?: string }[];
  totalDebt: number;
}

export const generateGlobalCustomerReportPDF = (data: GlobalReportData, language: string = 'en', settings?: any) => {
  const isAr = language === 'ar';
  const t = (translations as any)[language] || translations.en;
  const shop = {
    name: settings?.shopName || settings?.shop_name || SHOP_DETAILS.name,
    address: settings?.shopAddress || settings?.shop_address || SHOP_DETAILS.address,
    phone: settings?.shopPhone || settings?.shop_phone || SHOP_DETAILS.phone,
    email: settings?.shopEmail || settings?.shop_email || 'contact@example.com',
  };
  
  const doc = new jsPDF('p', 'mm', 'a4');
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 20;

  // Header Title
  doc.setFillColor(248, 250, 252);
  doc.rect(0, 0, pageWidth, 45, 'F');

  const titleText = isAr ? 'تقرير الديون الإجمالي' : 'GLOBAL DEBT REPORT';
  const titleImg = renderTextToImg(titleText, { size: 24, bold: true, color: '#1e293b' });
  const titleW = 80;
  const titleH = (doc as any).getImageProperties(titleImg).height * titleW / (doc as any).getImageProperties(titleImg).width;
  doc.addImage(titleImg, 'PNG', margin, margin - 5, titleW, titleH);

  doc.setFontSize(9);
  doc.setTextColor(100, 100, 100);
  doc.text(shop.name, pageWidth - margin, margin, { align: 'right' });
  doc.text(`${shop.address} | ${shop.phone}`, pageWidth - margin, margin + 5, { align: 'right' });
  
  let currentY = 60;
  
  // Total Highlights
  doc.setFillColor(254, 242, 242);
  doc.roundedRect(margin, currentY, pageWidth - margin * 2, 25, 3, 3, 'F');
  
  const sumLabel = isAr ? 'إجمالي المبالغ المستحقة بذمة الزبناء:' : 'TOTAL OUTSTANDING CUSTOMER DEBT:';
  const sumLabelImg = renderTextToImg(sumLabel, { size: 10, bold: true, color: '#991b1b' });
  doc.addImage(sumLabelImg, 'PNG', margin + 5, currentY + 5, isAr ? 50 : 70, 4);
  
  doc.setFontSize(22);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(220, 38, 38);
  doc.text(`${Number(data.totalDebt || 0).toFixed(2)} DH`, pageWidth - margin - 5, currentY + 16, { align: 'right' });
  
  currentY += 35;

  // Table
  const tableHeaders = isAr ? [[t.debt, t.phone, t.customerName]] : [[t.customerName, t.phone, t.debt]];
  const tableRows = (data.customers || []).map(c => [
    isAr ? `${Number(c.debt || 0).toFixed(2)} DH` : String(c.name || ''),
    c.phone || '-',
    isAr ? String(c.name || '') : `${Number(c.debt || 0).toFixed(2)} DH`
  ]);

  autoTable(doc, {
    startY: currentY,
    head: tableHeaders,
    body: tableRows,
    theme: 'grid',
    headStyles: { fillColor: [30, 41, 59], textColor: [255, 255, 255], fontSize: 10, fontStyle: 'bold', halign: 'center' },
    styles: { fontSize: 9, cellPadding: 4, halign: isAr ? 'right' : 'left' },
    columnStyles: { 0: { halign: isAr ? 'center' : 'left' }, 1: { halign: 'center' }, 2: { halign: isAr ? 'right' : 'center' } },
    didParseCell: (data) => prepareArabicCell(data),
    didDrawCell: (data) => drawArabicCell(doc, data)
  });

  // Footer info
  doc.setFontSize(8);
  doc.setTextColor(150, 150, 150);
  const confidentialityNote = isAr ? 'وثيقة سرية - للاستخدام الداخلي فقط' : 'Confidential Document - Internal Use Only';
  const noteImg = renderTextToImg(confidentialityNote, { size: 8, color: '#94a3b8' });
  doc.addImage(noteImg, 'PNG', (pageWidth - 80) / 2, pageHeight - margin, 80, 3);

  // Save (single download)
  const filename = `Global_Debt_Report_${new Date().toISOString().split('T')[0]}.pdf`;
  doc.save(filename);
};


interface HistoryReportData {
  type: 'SALES' | 'PAYMENTS' | 'ACTIVITY';
  period?: string;
  items: any[];
  totalAmount: number;
}

export const generateHistoryReportPDF = (data: HistoryReportData, language: string = 'en', settings?: any) => {
  const isAr = language === 'ar';
  const shop = {
    name: settings?.shopName || settings?.shop_name || SHOP_DETAILS.name,
    address: settings?.shopAddress || settings?.shop_address || SHOP_DETAILS.address,
    phone: settings?.shopPhone || settings?.shop_phone || SHOP_DETAILS.phone,
  };
  const doc = new jsPDF();
  const pageWidth = doc.internal.pageSize.getWidth();
  let currentY = 20;

  // Header Title
  const titleText = isAr 
    ? (data.type === 'SALES' ? 'تقرير المبيعات' : data.type === 'PAYMENTS' ? 'تقرير المدفوعات' : 'سجل الأنشطة') 
    : (data.type === 'SALES' ? 'SALES REPORT' : data.type === 'PAYMENTS' ? 'PAYMENTS REPORT' : 'ACTIVITY LOG');
  const titleImg = renderTextToImg(titleText, { size: 18, bold: true, color: '#1e293b' });
  const titleW = 60;
  const titleH = (doc as any).getImageProperties(titleImg).height * titleW / (doc as any).getImageProperties(titleImg).width;
  doc.addImage(titleImg, 'PNG', isAr ? pageWidth - 14 - titleW : 14, currentY, titleW, titleH);
  
  // Period
  if (data.period) {
    doc.setFontSize(10);
    doc.setTextColor(100, 100, 100);
    const periodText = isAr ? `الفترة: ${data.period}` : `Period: ${data.period}`;
    doc.text(periodText, isAr ? 14 : pageWidth - 14, currentY + titleH/2, { align: isAr ? 'left' : 'right' });
  }
  currentY += titleH + 15;

  // Total Summary (if applicable)
  if (data.type !== 'ACTIVITY') {
    doc.setDrawColor(240, 240, 240);
    doc.setFillColor(250, 250, 250);
    doc.roundedRect(14, currentY, pageWidth - 28, 15, 2, 2, 'FD');
    
    const totalLabel = isAr ? 'الإجمالي الكلي:' : 'TOTAL AMOUNT:';
    const totalLabelImg = renderTextToImg(totalLabel, { size: 9, bold: true });
    doc.addImage(totalLabelImg, 'PNG', isAr ? pageWidth - 50 : 19, currentY + 5.5, 30, 3.5);
    
    doc.setFontSize(12);
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(30, 41, 59);
    doc.text(`${Number(data.totalAmount || 0).toFixed(2)} DH`, isAr ? 19 : pageWidth - 19, currentY + 10, { align: isAr ? 'left' : 'right' });
    currentY += 25;
  }

  // Table
  autoTable(doc, {
    startY: currentY,
    head: [[
      isAr ? 'المبلغ' : 'AMOUNT',
      isAr ? 'الوصف' : 'DESCRIPTION',
      isAr ? 'التاريخ' : 'DATE',
    ]],
    body: (data.items || []).map(item => {
      const d = item.date ? new Date(item.date) : null;
      const dStr = d && !Number.isNaN(d.getTime()) ? d.toLocaleString(isAr ? 'ar-EG' : 'en-US') : '-';
      return [
        `${Number(item.amount || 0).toFixed(2)} DH`,
        String(item.description || ''),
        dStr
      ];
    }),
    styles: {
      font: 'helvetica',
      fontSize: 9,
      cellPadding: 4,
      halign: isAr ? 'right' : 'left'
    },
    headStyles: {
      fillColor: [51, 65, 85],
      textColor: 255,
      fontStyle: 'bold'
    },
    alternateRowStyles: {
      fillColor: [248, 250, 252]
    },
    columnStyles: {
      0: { cellWidth: 35, halign: 'center' },
      2: { cellWidth: 50, halign: 'center' }
    },
    didParseCell: (data) => prepareArabicCell(data),
    didDrawCell: (data) => drawArabicCell(doc, data)
  });

  doc.save(`History_Report_${data.type}_${new Date().getTime()}.pdf`);
};

interface TransactionReceiptData {
  customerName: string;
  type: 'DEBT' | 'PAYMENT' | 'CHARGE' | 'SALE';
  amount: number;
  date: string;
  description: string;
  saleId?: string;
  paymentMethod?: string;
  checkNumber?: string;
  checkOwner?: string;
  checkDueDate?: string;
}

export const generateTransactionReceiptPDF = (data: TransactionReceiptData, language: string = 'en', settings?: any) => {
  const isAr = language === 'ar';
  const shop = {
    name: settings?.shopName || settings?.shop_name || SHOP_DETAILS.name,
    address: settings?.shopAddress || settings?.shop_address || SHOP_DETAILS.address,
    phone: settings?.shopPhone || settings?.shop_phone || SHOP_DETAILS.phone,
    tagline: SHOP_DETAILS.tagline || 'SOLUTIONS AGRICOLES & INDUSTRIELLES'
  };

  // Use A5 format for a more professional receipt look
  const doc = new jsPDF('p', 'mm', 'a5');
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 15;

  // Header background
  doc.setFillColor(248, 250, 252);
  doc.rect(0, 0, pageWidth, 24, 'F');

  // Brand Name & Logo
  try {
    if (SHOP_DETAILS.logo) {
      try {
        doc.addImage(SHOP_DETAILS.logo, 'PNG', margin, 5, 8, 8);
      } catch (err) {
        doc.addImage(SHOP_DETAILS.logo, 'JPEG', margin, 5, 8, 8);
      }
    }
  } catch (e) {
    console.error('Error adding logo to PDF:', e);
  }

  doc.setFontSize(10);
  doc.setTextColor(30, 41, 59);
  doc.setFont('helvetica', 'bold');
  doc.text(shop.name, margin + 10, 9);
  
  doc.setFontSize(5);
  doc.setTextColor(100, 116, 139);
  doc.setFont('helvetica', 'normal');
  doc.text(shop.tagline, margin + 10, 12);

  // Shop Info (Right)
  const shopX = pageWidth - margin;
  doc.setFontSize(6);
  doc.setTextColor(100, 116, 139);
  doc.text(shop.address, shopX, 8, { align: 'right' });
  doc.text(`Tél: ${shop.phone}`, shopX, 11, { align: 'right' });
  
  // Document Title
  const safeDesc = String(data.description || '');
  const upperType = String(data.type || '').toUpperCase();
  const isReturn = upperType === 'RETURN' || upperType === 'DEBT_REDUCTION' || safeDesc.toLowerCase().includes('retour');
  const isCredit = upperType === 'PAYMENT' || upperType === 'DEBT_REDUCTION' || upperType === 'RETURN';
  let title = isCredit ? (isReturn ? 'BON DE RETOUR' : 'REÇU DE PAIEMENT') : 'BON DE DÉBIT';
  if (isAr) {
     title = isCredit ? (isReturn ? 'وصل إرجاع' : 'وصل أداء') : 'وصل دين';
  }

  let currentY = 35;
  
  if (isAr) {
     const titleImg = renderTextToImg(title, { size: 14, bold: true, color: '#0f172a' });
     const imgProps = (doc as any).getImageProperties(titleImg);
     const titleW = 40;
     const titleH = imgProps.height * titleW / imgProps.width;
     doc.addImage(titleImg, 'PNG', pageWidth/2 - titleW/2, currentY, titleW, titleH);
     currentY += titleH + 8;
  } else {
     doc.setFontSize(14);
     doc.setTextColor(15, 23, 42);
     doc.setFont('helvetica', 'bold');
     doc.text(title, pageWidth / 2, currentY, { align: 'center' });
     currentY += 12;
  }

  // Ref & Date
  const refText = `RÉF: #${data.saleId?.slice(0, 8).toUpperCase() || Math.random().toString(36).slice(2, 8).toUpperCase()}`;
  doc.setFontSize(9);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(71, 85, 105);
  doc.text(refText, margin, currentY);
  
  const parsedRecDate = data.date ? new Date(data.date) : new Date();
  const dateStr = (Number.isNaN(parsedRecDate.getTime()) ? new Date() : parsedRecDate).toLocaleString(isAr ? 'ar-EG' : 'fr-FR');
  doc.setFont('helvetica', 'normal');
  doc.text(`${isAr ? 'التاريخ' : 'Date'}: ${dateStr}`, pageWidth - margin, currentY, { align: 'right' });

  currentY += 8;

  // Customer Info Box
  doc.setFillColor(248, 250, 252);
  doc.setDrawColor(226, 232, 240);
  doc.roundedRect(margin, currentY, pageWidth - margin * 2, 16, 2, 2, 'FD');
  
  doc.setFontSize(7);
  doc.setTextColor(148, 163, 184);
  if (isAr) {
    const custLabelImg = renderTextToImg('العميل:', { size: 7, color: '#94a3b8' });
    if (custLabelImg) doc.addImage(custLabelImg, 'PNG', pageWidth - margin - 15, currentY + 3, 6, 2.5);
  } else {
    doc.text('CLIENT:', margin + 4, currentY + 5);
  }

  doc.setFontSize(10);
  doc.setTextColor(30, 41, 59);
  doc.setFont('helvetica', 'bold');
  const safeCustName = String(data.customerName || 'Client');
  if (isAr || containsArabic(safeCustName)) {
    const custNameImg = renderTextToImg(safeCustName, { size: 10, bold: true, color: '#1e293b' });
    if (custNameImg) {
      const props = (doc as any).getImageProperties(custNameImg);
      if (props?.height) {
        const w = Math.min(70, (props.width * 4) / props.height);
        doc.addImage(custNameImg, 'PNG', isAr ? pageWidth - margin - 4 - w : margin + 4, currentY + 7, w, 4);
      }
    }
  } else {
    doc.text(safeCustName, margin + 4, currentY + 11);
  }

  currentY += 24;

  // Description and Amount using AutoTable for a clean look
  let displayDescription = data.description;
  const isCheckPay = String(data.paymentMethod || '').toUpperCase() === 'CHECK';
  if (displayDescription === 'Payment Received') {
    if (isAr) {
      displayDescription = isCheckPay ? 'دفع بواسطة شيك' : 'دفع نقدي';
      if (data.checkNumber) displayDescription += ` رقم ` + data.checkNumber;
      if (data.checkOwner) displayDescription += ` - ` + data.checkOwner;
    } else {
      displayDescription = isCheckPay ? 'Paiement par chèque' : 'Paiement en espèces';
      if (data.checkNumber) displayDescription += ` N° ` + data.checkNumber;
      if (data.checkOwner) displayDescription += ` - ` + data.checkOwner;
    }
  }

  const amountNum = Number(data.amount || 0);
  // Fixed Arabic column header order to match RTL body columns [Amount, Description]
  const tableHead = isAr ? [['المبلغ', 'البيان']] : [['Désignation', 'Montant']];
  const tableBody = isAr ? [
    [`${amountNum.toFixed(2)} DH`, displayDescription]
  ] : [
    [displayDescription, `${amountNum.toFixed(2)} DH`]
  ];

  autoTable(doc, {
    startY: currentY,
    head: tableHead,
    body: tableBody,
    theme: 'grid',
    headStyles: { fillColor: [71, 85, 105], textColor: 255 },
    styles: { fontSize: 9, cellPadding: 6 },
    columnStyles: { 
      0: isAr ? { halign: 'center', cellWidth: 35 } : { halign: 'left' },
      1: isAr ? { halign: 'right' } : { halign: 'right', cellWidth: 35 }
    },
    didParseCell: (data) => prepareArabicCell(data),
    didDrawCell: (data) => drawArabicCell(doc, data)
  });

  currentY = (doc as any).lastAutoTable.finalY + 12;

  // Big Amount Box
  const boxW = 60;
  const boxX = pageWidth - margin - boxW;
  doc.setDrawColor(241, 245, 249);
  doc.setFillColor(248, 250, 252);
  doc.roundedRect(boxX, currentY, boxW, 16, 2, 2, 'FD');
  
  doc.setFontSize(7);
  doc.setTextColor(148, 163, 184);
  doc.setFont('helvetica', 'normal');
  doc.text(isAr ? 'المبلغ الإجمالي:' : 'MONTANT TOTAL:', boxX + 4, currentY + 6);
  
  doc.setFontSize(12);
  doc.setFont('helvetica', 'bold');
  if (isCredit) doc.setTextColor(22, 163, 74);
  else doc.setTextColor(220, 38, 38);
  
  doc.text(`${amountNum.toFixed(2)} DH`, boxX + boxW - 4, currentY + 12, { align: 'right' });

  // Add Cachet & Signature section
  currentY += 28;
  doc.setFontSize(8);
  doc.setTextColor(30, 41, 59);
  doc.setFont('helvetica', 'bold');
  if (isAr) {
    const sigImg = renderTextToImg('الختم والتوقيع', { size: 8, bold: true, color: '#1e293b' });
    doc.addImage(sigImg, 'PNG', margin + 10, currentY, 15, 4);
  } else {
    doc.text('Cachet & Signature', margin + 10, currentY);
  }
  
  doc.setDrawColor(200, 200, 200);
  doc.setLineDashPattern([1, 1], 0);
  // Drawing a dotted line for signature
  doc.line(margin + 5, currentY + 15, margin + 45, currentY + 15);
  doc.setLineDashPattern([], 0);

  // Footer
  doc.setFontSize(7);
  doc.setTextColor(148, 163, 184);
  doc.setFont('helvetica', 'normal');
  const footerText = isAr ? 'شكرا لثقتكم بنا' : 'Merci de votre confiance';
  doc.text(footerText, pageWidth / 2, pageHeight - 10, { align: 'center' });

  const filename = `${isReturn ? 'Retour' : 'Recu'}_${new Date().getTime()}.pdf`;
  doc.save(filename);
};

interface StockReportData {
  items: any[];
  generatedAt: string;
  language: string;
}

export const generateStockReportPDF = (data: StockReportData) => {
  const { items, generatedAt, language } = data;
  const isAr = language === 'ar';
  const isFr = language === 'fr';
  const doc = new jsPDF();
  
  doc.setFontSize(22);
  doc.setTextColor(51, 65, 85);
  doc.text(isAr ? 'تقرير المخزون الحرج' : isFr ? 'Rapport de Stock Critique' : 'Critical Stock Report', 105, 20, { align: 'center' });

  doc.setFontSize(12);
  doc.setTextColor(100, 116, 139);
  doc.text(`${isAr ? 'تم الإنشاء في' : isFr ? 'Généré le' : 'Generated at'}: ${generatedAt}`, 105, 30, { align: 'center' });

  doc.setLineWidth(0.5);
  doc.setDrawColor(226, 232, 240);
  doc.line(20, 40, 190, 40);

  const tableColumn = isAr ? 
    ["اسم المنتج", "المورد", "الكمية", "الحد الأدنى", "الحالة"] : 
    isFr ? 
    ["Nom du produit", "Fournisseur", "Qté", "Min", "Statut"] : 
    ["Product Name", "Supplier", "Qty", "Min", "Status"];

  const tableRows = items.map(p => [
    p.name || '',
    p.supplier || '-',
    String(p.qty ?? 0),
    String(p.minStock ?? 5),
    (p.qty ?? 0) === 0 ? (isAr ? "نفذ المخزون" : isFr ? "Rupture de Stock" : "Out of Stock") : (isAr ? "مخزون منخفض" : isFr ? "Stock Faible" : "Low Stock")
  ]);

  autoTable(doc, {
    startY: 50,
    head: [tableColumn],
    body: tableRows,
    theme: 'striped',
    headStyles: { fillColor: [239, 68, 68] },
    styles: { fontSize: 9, halign: isAr ? 'right' : 'left' },
    didParseCell: function (data: any) {
      prepareArabicCell(data);
    },
    didDrawCell: function (data: any) {
      if (data.section === 'body' && data.column.index === 4) {
        const status = data.cell.raw;
        let customColor = '#1a1a1a';
        if (status === 'Out of Stock' || status === 'نفذ المخزون' || status === 'Rupture de Stock') {
          customColor = '#ea580c'; // Orange-600
        } else if (status === 'Low Stock' || status === 'مخزون منخفض' || status === 'Stock Faible') {
          customColor = '#dc2626'; // Red-600
        }
        drawArabicCell(doc, data, customColor);
      } else {
        drawArabicCell(doc, data);
      }
    }
  });

  doc.save(`STOCK_ALERTS_REPORT_${Date.now()}.pdf`);
};

export const generateDamagesReportPDF = (data: any[], totalValue: number, language: string = 'en', settings?: any) => {
  const isAr = language === 'ar';
  const isFr = language === 'fr';
  const t = translations[language as 'en' | 'fr' | 'ar'] || translations.en;
  const doc = new jsPDF();
  const pageWidth = doc.internal.pageSize.getWidth();
  
  doc.setFontSize(22);
  doc.setTextColor(51, 65, 85);
  if (isAr || containsArabic(String(t.damagesTitle || ''))) {
    const dtImg = renderTextToImg(String(t.damagesTitle || 'Damages Report'), { size: 18, bold: true, color: '#334155' });
    if (dtImg) {
      const p = (doc as any).getImageProperties(dtImg);
      if (p?.height) {
        const h = 10;
        const w = Math.min(120, (p.width * h) / p.height);
        doc.addImage(dtImg, 'PNG', pageWidth / 2 - w / 2, 12, w, h);
      }
    }
  } else {
    doc.text(t.damagesTitle, pageWidth / 2, 20, { align: 'center' });
  }

  doc.setFontSize(12);
  doc.setTextColor(100, 116, 139);
  doc.text(`${isAr ? 'تاريخ التقرير' : isFr ? 'Date du rapport' : 'Date'}: ${new Date().toLocaleDateString(isAr ? 'ar-EG' : isFr ? 'fr-FR' : 'en-US')}`, pageWidth / 2, 30, { align: 'center' });

  doc.setLineWidth(0.5);
  doc.setDrawColor(226, 232, 240);
  doc.line(20, 40, pageWidth - 20, 40);

  const tableColumn = isAr ? 
    ["التاريخ", "المنتج", "الكمية", "تكلفة الوحدة", "الخسارة", "ملاحظة"] : 
    isFr ? 
    ["Date", "Produit", "Qté", "Coût Unitaire", "Perte Totale", "Motif"] : 
    ["Date", "Product", "Qty", "Unit Cost", "Total Loss", "Reason"];

  const safeRows = Array.isArray(data) ? data : [];
  const tableRows = safeRows.map(d => {
    const qty = Number(d.quantity ?? d.qty ?? 0);
    const cost = Number(d.costPrice ?? d.cost_price ?? 0);
    const dt = d.timestamp || d.date;
    const parsedDt = dt ? new Date(dt) : null;
    return [
      parsedDt && !Number.isNaN(parsedDt.getTime()) ? parsedDt.toLocaleDateString() : '-',
      d.productName || d.product_name || '',
      String(qty),
      `${cost.toFixed(2)} DH`,
      `${(qty * cost).toFixed(2)} DH`,
      (d.reason || '').replace('[DAMAGE] ', '')
    ];
  });

  autoTable(doc, {
    startY: 50,
    head: [tableColumn],
    body: tableRows,
    theme: 'striped',
    headStyles: { fillColor: [220, 38, 38] }, // Red for damages
    styles: { fontSize: 9, halign: isAr ? 'right' : 'left' },
    didParseCell: function (data: any) {
      if (typeof prepareArabicCell === 'function') prepareArabicCell(data);
    },
    didDrawCell: function (data: any) {
      if (typeof drawArabicCell === 'function') drawArabicCell(doc, data);
    }
  });

  const finalY = (doc as any).lastAutoTable.finalY + 15;
  
  // Total Loss Area
  const boxW = 80;
  const boxX = pageWidth - 20 - boxW;
  doc.setDrawColor(241, 245, 249);
  doc.setFillColor(254, 242, 242); // light red bg
  doc.roundedRect(boxX, finalY, boxW, 25, 2, 2, 'FD');
  
  doc.setFontSize(10);
  doc.setTextColor(153, 27, 27);
  doc.text(isAr ? 'إجمالي الخسارة (درهم):' : isFr ? 'PERTE TOTALE (DH):' : 'TOTAL LOSS (DH):', boxX + boxW / 2, finalY + 8, { align: 'center' });
  
  doc.setFontSize(18);
  doc.setFont('helvetica', 'bold');
  doc.text(`${Number(totalValue || 0).toFixed(2)} DH`, boxX + boxW / 2, finalY + 18, { align: 'center' });

  doc.save(`Damaged_Goods_Report_${Date.now()}.pdf`);
};

export const generateFinancialDashboardPDF = (data: {
  shopName?: string;
  totalRevenue: number;
  transactionsCount: number;
  totalRealizedProfit: number;
  expectedProfit: number;
  inventoryValue: number;
  totalCustomerDebt: number;
  totalSupplierDebt: number;
  pendingChecksTotal: number;
  totalDamagesLoss: number;
  dailyProfit: number;
  weeklyProfit: number;
  monthlyProfit: number;
  yearlyProfit: number;
  netCashToday: number;
  topDebtors: any[];
  topProducts: any[];
  language?: string;
}) => {
  const {
    shopName = SHOP_DETAILS.name,
    totalRevenue = 0,
    transactionsCount = 0,
    totalRealizedProfit = 0,
    expectedProfit = 0,
    inventoryValue = 0,
    totalCustomerDebt = 0,
    totalSupplierDebt = 0,
    pendingChecksTotal = 0,
    totalDamagesLoss = 0,
    dailyProfit = 0,
    weeklyProfit = 0,
    monthlyProfit = 0,
    yearlyProfit = 0,
    netCashToday = 0,
    topDebtors = [],
    topProducts = [],
    language = 'fr'
  } = data;

  const isAr = language === 'ar';
  const doc = new jsPDF('p', 'mm', 'a4');
  const pageWidth = doc.internal.pageSize.getWidth();

  // Header Banner
  doc.setFillColor(5, 150, 105); // Emerald 600
  doc.rect(0, 0, pageWidth, 32, 'F');

  doc.setTextColor(255, 255, 255);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(18);
  doc.text(shopName || 'AGRI BOUTABSSIL', 15, 14);

  doc.setFontSize(11);
  doc.setFont('helvetica', 'normal');
  doc.text('SYNTHESE FINANCIERE & TRESORERIE', 15, 23);

  doc.setFontSize(9);
  doc.text(`Date : ${new Date().toLocaleString('fr-FR')}`, pageWidth - 15, 19, { align: 'right' });

  // Section 1: Global Indicators Table
  autoTable(doc, {
    startY: 40,
    head: [[isAr ? 'المؤشر المالي' : 'Indicateur Financier', isAr ? 'القيمة (درهم)' : 'Montant / Valeur']],
    body: [
      [isAr ? 'إجمالي المبيعات (Chiffre d\'Affaires)' : 'Chiffre d\'Affaires Global (Net)', `${formatNumber(totalRevenue)} DH (${transactionsCount} ventes)`],
      [isAr ? 'الربح الصافي المحقق' : 'Bénéfice Net Réalisé (Cumulé)', `${formatNumber(totalRealizedProfit)} DH`],
      [isAr ? 'سيولة الصندوق اليوم (Caisse du Jour)' : 'Trésorerie / Caisse Nette Aujourd\'hui', `${formatNumber(netCashToday)} DH`],
      [isAr ? 'قيمة المخزون الحالية (بسعر التكلفة)' : 'Valeur du Stock Actuel (Coût d\'achat)', `${formatNumber(inventoryValue)} DH`],
      [isAr ? 'الربح المتوقع من المخزون' : 'Marge Prévisionnelle sur Stock', `${formatNumber(expectedProfit)} DH`],
      [isAr ? 'إجمالي ديون الزبائن (Créances Clients)' : 'Créances Clients (Dettes à recouvrer)', `${formatNumber(totalCustomerDebt)} DH`],
      [isAr ? 'شيكات وكمبيالات في المحفظة' : 'Chèques Clients en Portefeuille (En attente)', `${formatNumber(pendingChecksTotal)} DH`],
      [isAr ? 'ديون الموردين (Dettes Fournisseurs)' : 'Dettes Fournisseurs', `${formatNumber(totalSupplierDebt)} DH`],
      [isAr ? 'إجمالي الخسائر والتلف' : 'Pertes & Marchandises Endommagées', `${formatNumber(totalDamagesLoss)} DH`],
    ],
    theme: 'striped',
    headStyles: { fillColor: [5, 150, 105], fontSize: 10 },
    styles: { fontSize: 9.5, cellPadding: 3.5 },
    columnStyles: {
      1: { halign: 'right', fontStyle: 'bold' }
    },
    didParseCell: (cellData: any) => prepareArabicCell(cellData),
    didDrawCell: (cellData: any) => drawArabicCell(doc, cellData)
  });

  // Section 2: Period Profits Table
  const startY2 = (doc as any).lastAutoTable.finalY + 10;
  autoTable(doc, {
    startY: startY2,
    head: [[
      isAr ? 'ربح اليوم' : 'Bénéfice Aujourd\'hui',
      isAr ? 'ربح الأسبوع' : 'Bénéfice Semaine',
      isAr ? 'ربح الشهر' : 'Bénéfice Ce Mois',
      isAr ? 'ربح السنة' : 'Bénéfice Cette Année'
    ]],
    body: [[
      `${formatNumber(dailyProfit)} DH`,
      `${formatNumber(weeklyProfit)} DH`,
      `${formatNumber(monthlyProfit)} DH`,
      `${formatNumber(yearlyProfit)} DH`
    ]],
    theme: 'grid',
    headStyles: { fillColor: [15, 23, 42], halign: 'center', fontSize: 9.5 },
    bodyStyles: { halign: 'center', fontStyle: 'bold', fontSize: 10.5, textColor: [5, 150, 105] },
    didParseCell: (cellData: any) => prepareArabicCell(cellData),
    didDrawCell: (cellData: any) => drawArabicCell(doc, cellData)
  });

  // Section 3: Top Products & Top Debtors
  let currentY = (doc as any).lastAutoTable.finalY + 10;
  if (topProducts.length > 0) {
    autoTable(doc, {
      startY: currentY,
      head: [[isAr ? 'أكثر المنتجات مبيعاً' : 'Top Produits Vendus', isAr ? 'الكمية المباعة' : 'Qté Vendue', isAr ? 'المداخيل' : 'Chiffre d\'Affaires']],
      body: topProducts.slice(0, 5).map((p: any) => [
        p.name || '-',
        String(p.qty || 0),
        `${formatNumber(p.totalRevenue || p.total_revenue || (p.price * p.qty))} DH`
      ]),
      theme: 'striped',
      headStyles: { fillColor: [16, 185, 129], fontSize: 9.5 },
      styles: { fontSize: 9 },
      columnStyles: { 1: { halign: 'center' }, 2: { halign: 'right', fontStyle: 'bold' } },
      didParseCell: (cellData: any) => prepareArabicCell(cellData),
      didDrawCell: (cellData: any) => drawArabicCell(doc, cellData)
    });
    currentY = (doc as any).lastAutoTable.finalY + 10;
  }

  if (topDebtors.length > 0) {
    autoTable(doc, {
      startY: currentY,
      head: [[isAr ? 'أكبر المدينين (الزبائن)' : 'Principaux Clients Débiteurs', isAr ? 'الهاتف' : 'Téléphone', isAr ? 'الدين المتبقي' : 'Dette Actuelle']],
      body: topDebtors.slice(0, 5).map((c: any) => [
        c.name || '-',
        c.phone || '-',
        `${formatNumber(c.debt || 0)} DH`
      ]),
      theme: 'striped',
      headStyles: { fillColor: [220, 38, 38], fontSize: 9.5 },
      styles: { fontSize: 9 },
      columnStyles: { 2: { halign: 'right', fontStyle: 'bold', textColor: [220, 38, 38] } },
      didParseCell: (cellData: any) => prepareArabicCell(cellData),
      didDrawCell: (cellData: any) => drawArabicCell(doc, cellData)
    });
  }

  doc.save(`Synthese_Financiere_${new Date().toISOString().split('T')[0]}.pdf`);
};

export const generatePeriodArchiveReportPDF = (data: {
  report: any;
  periodLabel: string;
  shopName?: string;
  currency?: string;
  language?: string;
  canSeeProfits?: boolean;
}) => {
  const {
    report,
    periodLabel,
    shopName = SHOP_DETAILS.name,
    currency = 'DH',
    language = 'fr',
    canSeeProfits = true
  } = data;

  const isAr = language === 'ar';
  const isYearly = report.periodType === 'yearly';
  const doc = new jsPDF('p', 'mm', 'a4');
  const pageWidth = doc.internal.pageSize.getWidth();

  // Header Banner (Deep Slate/Emerald for Yearly, Emerald for Monthly)
  if (isYearly) {
    doc.setFillColor(15, 23, 42);
  } else {
    doc.setFillColor(5, 150, 105);
  }
  doc.rect(0, 0, pageWidth, 34, 'F');

  doc.setTextColor(255, 255, 255);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(17);
  doc.text(shopName || 'AGRI BOUTABSSIL', 15, 13);

  doc.setFontSize(11);
  doc.setFont('helvetica', 'normal');
  const titleFr = isYearly ? `BILAN ANNUEL ARCHIVE — ${periodLabel}` : `RAPPORT MENSUEL — ${periodLabel}`;
  doc.text(titleFr, 15, 22);

  doc.setFontSize(8.5);
  const statusLabel = report.status === 'live' ? 'EN COURS' : 'ARCHIVE OFFICIEL';
  doc.text(`${statusLabel}  |  Edité le ${new Date().toLocaleDateString('fr-FR')}`, 15, 29);

  // 1. Key Financial Summary Table
  const summaryRows: any[] = [
    [isAr ? 'إجمالي المبيعات الخام' : 'Ventes Brutes (Avant retours)', `${formatNumber(report.grossSales)} ${currency}`],
    [isAr ? 'المرتجعات والردود' : `Retours Clients (${report.returnsCount || 0})`, `- ${formatNumber(report.totalReturns)} ${currency}`],
    [isAr ? 'صافي رقم المعاملات (CA Net)' : 'Chiffre d\'Affaires Net', `${formatNumber(report.totalRevenue)} ${currency}`],
    [isAr ? 'مجموع التخفيضات (Remises)' : 'Total des Remises Accordées', `${formatNumber(report.totalDiscount)} ${currency}`],
    [isAr ? 'عدد الفواتير / متوسط الفاتورة' : 'Nombre de Ventes / Panier Moyen', `${report.transactionsCount || 0} ventes  (${formatNumber(report.avgBasket)} ${currency} / vente)`],
  ];

  if (canSeeProfits) {
    summaryRows.push(
      [isAr ? 'الربح الصافي المحقق' : 'Bénéfice Net Réalisé', `${formatNumber(report.netProfit)} ${currency}`],
      [isAr ? 'نسبة هامش الربح' : 'Taux de Marge Nette', `${Number(report.profitMargin || 0).toFixed(1)} %`]
    );
  }

  summaryRows.push(
    [isAr ? 'السيولة الصافية (Trésorerie Nette)' : 'Trésorerie Nette (Flux de Caisse)', `${formatNumber(report.netCashFlow)} ${currency}`],
    [isAr ? 'تحصيلات ديون الزبائن' : 'Règlements Clients Encaissés', `+ ${formatNumber(report.customerPayments)} ${currency}`],
    [isAr ? 'أداءات الموردين (نقداً)' : 'Paiements Fournisseurs (Espèces)', `- ${formatNumber(report.supplierPayments)} ${currency}`],
    [isAr ? 'خسائر التلف والضياع' : `Pertes & Avaries (${report.damagesCount || 0})`, `- ${formatNumber(report.damagesLoss)} ${currency}`]
  );

  autoTable(doc, {
    startY: 41,
    head: [[isAr ? 'المؤشر المالي' : 'Indicateur Financier', isAr ? 'القيمة' : 'Montant / Valeur']],
    body: summaryRows,
    theme: 'striped',
    headStyles: { fillColor: isYearly ? [15, 23, 42] : [5, 150, 105], fontSize: 10 },
    styles: { fontSize: 9.2, cellPadding: 3 },
    columnStyles: { 1: { halign: 'right', fontStyle: 'bold' } },
    didParseCell: (cellData: any) => prepareArabicCell(cellData),
    didDrawCell: (cellData: any) => drawArabicCell(doc, cellData)
  });

  // 2. Payment Methods Breakdown
  let currentY = (doc as any).lastAutoTable.finalY + 8;
  autoTable(doc, {
    startY: currentY,
    head: [[
      isAr ? 'نقداً (Espèces)' : 'Ventes Espèces',
      isAr ? 'بطاقة (Carte)' : 'Ventes Carte',
      isAr ? 'شيك (Chèque)' : 'Ventes Chèque',
      isAr ? 'كريدي (Crédit)' : 'Ventes Crédit'
    ]],
    body: [[
      `${formatNumber(report.cashSales)} ${currency}`,
      `${formatNumber(report.cardSales)} ${currency}`,
      `${formatNumber(report.checkSales)} ${currency}`,
      `${formatNumber(report.debtSales)} ${currency}`
    ]],
    theme: 'grid',
    headStyles: { fillColor: [30, 41, 59], halign: 'center', fontSize: 9 },
    bodyStyles: { halign: 'center', fontStyle: 'bold', fontSize: 9.5 },
    didParseCell: (cellData: any) => prepareArabicCell(cellData),
    didDrawCell: (cellData: any) => drawArabicCell(doc, cellData)
  });

  currentY = (doc as any).lastAutoTable.finalY + 8;

  // 3. Monthly Breakdown Table (for Yearly Reports)
  const monthNamesFr = ['Janvier', 'Février', 'Mars', 'Avril', 'Mai', 'Juin', 'Juillet', 'Août', 'Septembre', 'Octobre', 'Novembre', 'Décembre'];
  if (isYearly && Array.isArray(report.monthlyBreakdown) && report.monthlyBreakdown.length > 0) {
    const mHead = canSeeProfits
      ? [[isAr ? 'الشهر' : 'Mois', isAr ? 'الفواتير' : 'Ventes', isAr ? 'رقم المعاملات' : 'CA Net', isAr ? 'الربح الصافي' : 'Bénéfice Net', isAr ? 'المرتجعات' : 'Retours', isAr ? 'التلف' : 'Avaries']]
      : [[isAr ? 'الشهر' : 'Mois', isAr ? 'الفواتير' : 'Ventes', isAr ? 'رقم المعاملات' : 'CA Net', isAr ? 'المرتجعات' : 'Retours', isAr ? 'التلف' : 'Avaries']];

    const mBody = report.monthlyBreakdown.map((m: any) => {
      const mName = monthNamesFr[(m.month || 1) - 1] || `M${m.month}`;
      if (canSeeProfits) {
        return [
          mName,
          String(m.transactions || 0),
          `${formatNumber(m.revenue)} ${currency}`,
          `${formatNumber(m.profit)} ${currency}`,
          `${formatNumber(m.returns)} ${currency}`,
          `${formatNumber(m.damages)} ${currency}`
        ];
      }
      return [
        mName,
        String(m.transactions || 0),
        `${formatNumber(m.revenue)} ${currency}`,
        `${formatNumber(m.returns)} ${currency}`,
        `${formatNumber(m.damages)} ${currency}`
      ];
    });

    autoTable(doc, {
      startY: currentY,
      head: mHead,
      body: mBody,
      theme: 'striped',
      headStyles: { fillColor: [5, 150, 105], fontSize: 8.5 },
      styles: { fontSize: 8.5, cellPadding: 2.5 },
      columnStyles: canSeeProfits
        ? {
            1: { halign: 'center' },
            2: { halign: 'right', fontStyle: 'bold' },
            3: { halign: 'right', fontStyle: 'bold' },
            4: { halign: 'right' },
            5: { halign: 'right' }
          }
        : {
            1: { halign: 'center' },
            2: { halign: 'right', fontStyle: 'bold' },
            3: { halign: 'right' },
            4: { halign: 'right' }
          },
      didParseCell: (cellData: any) => prepareArabicCell(cellData),
      didDrawCell: (cellData: any) => drawArabicCell(doc, cellData)
    });
    currentY = (doc as any).lastAutoTable.finalY + 8;
  }

  // 4. Top Products
  if (Array.isArray(report.topProducts) && report.topProducts.length > 0) {
    if (currentY > 235) {
      doc.addPage();
      currentY = 18;
    }
    const pHead = canSeeProfits
      ? [[isAr ? 'أكثر المنتجات مبيعاً' : 'Top Produits Vendus', isAr ? 'الكمية' : 'Qté', isAr ? 'المداخيل' : 'Chiffre d\'Affaires', isAr ? 'الربح' : 'Bénéfice']]
      : [[isAr ? 'أكثر المنتجات مبيعاً' : 'Top Produits Vendus', isAr ? 'الكمية' : 'Qté', isAr ? 'المداخيل' : 'Chiffre d\'Affaires']];

    const pBody = report.topProducts.slice(0, 8).map((p: any) => canSeeProfits
      ? [p.name || '-', String(p.qty || 0), `${formatNumber(p.totalRevenue)} ${currency}`, `${formatNumber(p.profit)} ${currency}`]
      : [p.name || '-', String(p.qty || 0), `${formatNumber(p.totalRevenue)} ${currency}`]
    );

    autoTable(doc, {
      startY: currentY,
      head: pHead,
      body: pBody,
      theme: 'striped',
      headStyles: { fillColor: [16, 185, 129], fontSize: 9 },
      styles: { fontSize: 8.5, cellPadding: 2.5 },
      columnStyles: { 1: { halign: 'center' }, 2: { halign: 'right', fontStyle: 'bold' }, 3: { halign: 'right', fontStyle: 'bold' } },
      didParseCell: (cellData: any) => prepareArabicCell(cellData),
      didDrawCell: (cellData: any) => drawArabicCell(doc, cellData)
    });
    currentY = (doc as any).lastAutoTable.finalY + 8;
  }

  // 5. Top Customers
  if (Array.isArray(report.topCustomers) && report.topCustomers.length > 0) {
    if (currentY > 245) {
      doc.addPage();
      currentY = 18;
    }
    autoTable(doc, {
      startY: currentY,
      head: [[isAr ? 'أفضل الزبائن' : 'Meilleurs Clients', isAr ? 'عدد الفواتير' : 'Factures', isAr ? 'المجموع' : 'Total Achats']],
      body: report.topCustomers.slice(0, 5).map((c: any) => [
        c.name || '-',
        String(c.transactionsCount || 0),
        `${formatNumber(c.totalSpent)} ${currency}`
      ]),
      theme: 'striped',
      headStyles: { fillColor: [79, 70, 229], fontSize: 9 },
      styles: { fontSize: 8.5, cellPadding: 2.5 },
      columnStyles: { 1: { halign: 'center' }, 2: { halign: 'right', fontStyle: 'bold' } },
      didParseCell: (cellData: any) => prepareArabicCell(cellData),
      didDrawCell: (cellData: any) => drawArabicCell(doc, cellData)
    });
    currentY = (doc as any).lastAutoTable.finalY + 8;
  }

  // 6. Optional Archive Notes
  if (report.notes && String(report.notes).trim()) {
    if (currentY > 255) {
      doc.addPage();
      currentY = 18;
    }
    autoTable(doc, {
      startY: currentY,
      head: [[isAr ? 'ملاحظات الأرشيف' : 'Notes & Observations d\'Archive']],
      body: [[String(report.notes).trim()]],
      theme: 'grid',
      headStyles: { fillColor: [71, 85, 105], fontSize: 9 },
      styles: { fontSize: 9, cellPadding: 3.5 },
      didParseCell: (cellData: any) => prepareArabicCell(cellData),
      didDrawCell: (cellData: any) => drawArabicCell(doc, cellData)
    });
  }

  const safeKey = String(report.periodKey || 'rapport').replace(/[^a-zA-Z0-9_-]/g, '_');
  doc.save(`${isYearly ? 'Bilan_Annuel' : 'Rapport_Mensuel'}_${safeKey}.pdf`);
};



