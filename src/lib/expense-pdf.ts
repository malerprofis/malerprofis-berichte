import { format, parseISO } from 'date-fns';
import type { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import {
  PAGE_HEIGHT,
  createPdf,
  loadPdfFonts,
  contentLeft,
  contentRight,
  contentWidth,
  drawLetterhead,
  drawMeta,
  drawSignature,
  drawTitle,
  finishPages,
  lastTableEnd,
  pdfDesign,
  tableOptions,
  tableTop,
  useText,
  type PdfDesign,
  type PdfLogo,
} from './pdf/design.ts';
import { loadPdfLogo } from './pdf/logo.ts';
import {
  expenseListFileName,
  formatAmount,
  initials,
  isEntertainment,
  numberReceipts,
  payoutLabel,
  receiptFileName,
  restCents,
  sumCents,
  toCents,
} from './expenses.ts';
import type { ExpenseReceipt, ExpenseSettlement } from './database.types.ts';

type NumberedReceipt = ExpenseReceipt & { number: number };

/**
 * Die PDFs einer Auslagen-Abrechnung: die „Liste der Belege“ mit der Tabelle
 * wie in der bisherigen Excel-Vorlage, und je Beleg ein eigenes PDF mit seinen
 * Fotos. Einzeln, damit das Büro jeden Beleg auf sein Projekt ziehen kann.
 * Für die Vorschau im Designer gibt es alles auch in einem Dokument.
 *
 * Wie beim Wochenbericht ohne Zugriff auf Datenbank oder Oberfläche — die
 * Fotos kommen schon geladen herein. Die Gestaltung kommt aus
 * `pdf/design.json`.
 */

export interface ExpensePdfData {
  firstName: string;
  lastName: string;
  settlement: ExpenseSettlement;
  receipts: ExpenseReceipt[];
  /** Foto-Pfad → Bild als DataURL. Fehlt ein Foto, steht ein Hinweis im PDF. */
  photos: Record<string, string>;
}

/** Oberkante des Fotobereichs auf einer Belegseite, unter der Überschrift. */
const PHOTO_TOP = 34;
const PHOTO_GAP = 6;

export function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error ?? new Error('Foto konnte nicht gelesen werden'));
    reader.readAsDataURL(blob);
  });
}

function dateText(isoDate: string): string {
  return format(parseISO(isoDate), 'dd.MM.yyyy');
}

/** Foto in den Kasten einpassen, Seitenverhältnis bleibt, waagerecht mittig. */
function drawPhoto(doc: jsPDF, dataUrl: string, x: number, y: number, maxWidth: number, maxHeight: number) {
  const props = doc.getImageProperties(dataUrl);
  const ratio = props.width / props.height;
  let width = maxWidth;
  let height = maxWidth / ratio;
  if (height > maxHeight) {
    height = maxHeight;
    width = maxHeight * ratio;
  }
  const type = dataUrl.startsWith('data:image/png') ? 'PNG' : 'JPEG';
  doc.addImage(dataUrl, type, x + (maxWidth - width) / 2, y, width, height);
}

/**
 * Die Angaben des Bewirtungsbelegs über den Fotos: Personen, Anlass,
 * Unterschrift. Ort, Datum und Betrag stehen schon in der Kopfzeile der Seite.
 * Gibt zurück, wo darunter die Fotos anfangen dürfen.
 */
function drawEntertainment(doc: jsPDF, receipt: ExpenseReceipt, top: number, d: PdfDesign): number {
  const width = contentWidth(d);
  const size = d.receiptPage.infoSize;
  let y = top;
  useText(doc, d, { size: size + 1, bold: true });
  doc.text('Angaben zur Bewirtung', contentLeft(d), y);
  y += 6;
  const fields: [string, string | null][] = [
    ['Bewirtete Personen', receipt.entertainment_guests],
    ['Anlass', receipt.entertainment_occasion],
  ];
  for (const [label, value] of fields) {
    useText(doc, d, { size });
    const lines = doc.splitTextToSize(`${label}: ${value?.trim() || '-'}`, width) as string[];
    doc.text(lines, contentLeft(d), y);
    y += lines.length * 4.5 + 1.5;
  }
  drawSignature(doc, 'Unterschrift Mitarbeiter:', receipt.entertainment_signature, contentLeft(d), y + 3, d);
  return y + d.signature.height + 18;
}

function fullNameOf(data: ExpensePdfData): string {
  return `${data.firstName} ${data.lastName}`.trim();
}

/** Briefkopf, Kopfdaten und die beiden Tabellen: die „Liste der Belege“. */
function drawReceiptList(doc: jsPDF, data: ExpensePdfData, receipts: NumberedReceipt[], logo: PdfLogo, d: PdfDesign) {
  const { settlement } = data;
  const fullName = fullNameOf(data);

  drawLetterhead(doc, logo, d);
  const metaTop = drawTitle(doc, d.title.expenses, d);
  const kinds = [...new Set(settlement.payouts.map((p) => payoutLabel(p.kind)))];
  const metaEnd = drawMeta(
    doc,
    [
      ['Monat', format(parseISO(settlement.month), 'MM/yyyy')],
      ['Name', `${fullName} (${initials(data.firstName, data.lastName)})`],
      ['Datum', dateText(settlement.settled_on)],
      ['Art der Auszahlung', kinds.join(', ')],
    ],
    metaTop,
    d,
  );

  const vat7Total = receipts.reduce((sum, r) => sum + toCents(r.vat7), 0);
  const vat19Total = receipts.reduce((sum, r) => sum + toCents(r.vat19), 0);
  const grossTotal = sumCents(receipts);
  const amountColumns = {
    4: { halign: 'right' as const },
    5: { halign: 'right' as const },
    6: { halign: 'right' as const },
  };

  autoTable(doc, {
    ...tableOptions(d),
    startY: tableTop(metaEnd, d),
    head: [['Beleg-Nr.', 'Datum', 'Name/Ort', 'Art', 'MwSt 7 %', 'MwSt 19 %', 'Brutto gesamt']],
    body: receipts.map((r) => [
      String(r.number),
      dateText(r.receipt_date),
      r.vendor,
      r.category,
      // Leere Zellen statt 0,00 — wie in der Vorlage.
      toCents(r.vat7) > 0 ? formatAmount(toCents(r.vat7)) : '',
      toCents(r.vat19) > 0 ? formatAmount(toCents(r.vat19)) : '',
      formatAmount(toCents(r.gross)),
    ]),
    foot: [
      [
        { content: 'Summe (EUR)', colSpan: 4, styles: { halign: 'right' as const } },
        { content: formatAmount(vat7Total), styles: { halign: 'right' as const } },
        { content: formatAmount(vat19Total), styles: { halign: 'right' as const } },
        { content: formatAmount(grossTotal), styles: { halign: 'right' as const } },
      ],
    ],
    columnStyles: amountColumns,
  });

  autoTable(doc, {
    ...tableOptions(d),
    startY: lastTableEnd(doc) + 10,
    head: [['Datum', 'Auszahlung', 'Name', 'Betrag (EUR)']],
    body: settlement.payouts.map((p) => [
      dateText(p.date),
      payoutLabel(p.kind),
      fullName,
      formatAmount(toCents(p.amount)),
    ]),
    foot: [
      [
        { content: 'Rest', colSpan: 3, styles: { halign: 'right' as const } },
        {
          content: formatAmount(restCents(grossTotal, settlement.payouts)),
          styles: { halign: 'right' as const },
        },
      ],
    ],
    columnStyles: { 3: { halign: 'right' as const } },
  });
}

/**
 * Die Seiten eines Belegs mit seinen Fotos. Die erste Seite kommt auf die
 * aktuelle Seite des Dokuments, jede weitere wird angehängt.
 */
function drawReceiptPages(doc: jsPDF, data: ExpensePdfData, receipt: NumberedReceipt, d: PdfDesign) {
  const paths = receipt.photo_paths;
  const perPage = Math.max(1, Math.round(d.receiptPage.photosPerPage));
  const pages = Math.max(1, Math.ceil(paths.length / perPage));
  // Name und Monat stehen mit drauf, weil das PDF allein im Projekt liegt.
  const owner = `${fullNameOf(data)} · Auslagen ${format(parseISO(data.settlement.month), 'MM/yyyy')}`;
  for (let page = 0; page < pages; page++) {
    if (page > 0) doc.addPage();
    useText(doc, d, { size: d.receiptPage.titleSize, bold: d.title.bold, color: d.title.color });
    doc.text(`Beleg Nr. ${receipt.number}${page > 0 ? ' (Fortsetzung)' : ''}`, contentLeft(d), 18);
    useText(doc, d, { size: d.receiptPage.infoSize });
    doc.text(owner, contentRight(d), 18, { align: 'right' });
    doc.text(
      `${dateText(receipt.receipt_date)} · ${receipt.vendor} · ${receipt.category} · ${formatAmount(toCents(receipt.gross))} EUR`,
      contentLeft(d),
      25,
      { maxWidth: contentWidth(d) },
    );

    // Die Bewirtungsangaben gehören auf die erste Seite des Belegs.
    const photoTop =
      page === 0 && isEntertainment(receipt.category) ? drawEntertainment(doc, receipt, PHOTO_TOP, d) : PHOTO_TOP;
    const onPage = paths.slice(page * perPage, (page + 1) * perPage);
    // Unten bleibt Platz für eine Fußzeile.
    const photoBottom = PAGE_HEIGHT - 12;
    const slotHeight =
      (photoBottom - photoTop - PHOTO_GAP * Math.max(0, onPage.length - 1)) / Math.max(1, onPage.length);
    onPage.forEach((path, i) => {
      const y = photoTop + i * (slotHeight + PHOTO_GAP);
      const dataUrl = data.photos[path];
      try {
        if (!dataUrl) throw new Error(`Foto ${path} fehlt`);
        drawPhoto(doc, dataUrl, contentLeft(d), y, contentWidth(d), slotHeight);
      } catch (error) {
        // Ein kaputtes Foto darf nicht die ganze Abrechnung verhindern.
        console.error('Belegfoto konnte nicht ins PDF:', error);
        doc.text('[Foto konnte nicht geladen werden]', contentLeft(d), y + 10);
      }
    });
  }
}

/** Nur die „Liste der Belege“, ohne Fotos. */
export function renderReceiptListPdf(data: ExpensePdfData, logo: PdfLogo, d: PdfDesign = pdfDesign): jsPDF {
  const doc = createPdf(d);
  drawReceiptList(doc, data, numberReceipts(data.receipts), logo, d);
  finishPages(doc, d);
  return doc;
}

/** Ein Beleg als eigenes PDF, Nummer wie in der Liste. */
export function renderReceiptPdf(data: ExpensePdfData, receipt: NumberedReceipt, d: PdfDesign = pdfDesign): jsPDF {
  const doc = createPdf(d);
  drawReceiptPages(doc, data, receipt, d);
  finishPages(doc, d);
  return doc;
}

/**
 * Liste und alle Belege in einem Dokument — nur für die Vorschau im
 * PDF-Designer, damit dort alle Seiten auf einen Blick zu sehen sind.
 */
export function renderExpensePdf(data: ExpensePdfData, logo: PdfLogo, d: PdfDesign = pdfDesign): jsPDF {
  const doc = createPdf(d);
  const receipts = numberReceipts(data.receipts);
  drawReceiptList(doc, data, receipts, logo, d);
  for (const receipt of receipts) {
    doc.addPage();
    drawReceiptPages(doc, data, receipt, d);
  }
  finishPages(doc, d);
  return doc;
}

export interface ExpensePdfFile {
  /** Anzeige in der Oberfläche: „Liste der Belege“, „Beleg 1“ … */
  label: string;
  fileName: string;
  blob: Blob;
}

/** Baut die „Liste der Belege“ und je Beleg ein PDF, in dieser Reihenfolge. */
export async function buildExpensePdfs(data: ExpensePdfData): Promise<ExpensePdfFile[]> {
  await loadPdfFonts(pdfDesign);
  const logo = await loadPdfLogo();
  const { lastName } = data;
  const { month } = data.settlement;
  const files: ExpensePdfFile[] = [
    {
      label: 'Liste der Belege',
      fileName: expenseListFileName(lastName, month),
      blob: renderReceiptListPdf(data, logo).output('blob'),
    },
  ];
  for (const receipt of numberReceipts(data.receipts)) {
    files.push({
      label: `Beleg ${receipt.number}`,
      fileName: receiptFileName(receipt.number, lastName, month),
      blob: renderReceiptPdf(data, receipt).output('blob'),
    });
  }
  return files;
}

/** Stößt den Download einer fertigen Datei an. */
export function downloadPdfFile(file: Pick<ExpensePdfFile, 'fileName' | 'blob'>): void {
  const url = URL.createObjectURL(file.blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = file.fileName;
  a.click();
  // Später freigeben: Safari bricht sonst manchmal den Download ab.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
