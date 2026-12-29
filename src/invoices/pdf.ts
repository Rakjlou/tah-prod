import PDFDocument from 'pdfkit';
import { formatDay } from '../dates.ts';
import { formatEuros } from '../money.ts';
import type { Association } from '../settings/settings.ts';
import { formatQuantity } from './form.ts';
import type { Invoice } from './invoices.ts';

const LEFT = 50;
const RIGHT = 545;
const WIDTH = RIGHT - LEFT;
const BOTTOM = 780;
const COLUMNS = { description: 280, quantity: 50, unit: 80, total: 85 };

/** Fabrique le PDF d'une facture. Un brouillon est marqué comme tel. */
export function renderInvoice(invoice: Invoice, association: Association, bandName: string): Promise<Buffer> {
    const title = invoice.number ? `Facture ${invoice.number}` : 'Brouillon de facture';
    const doc = new PDFDocument({ size: 'A4', margin: LEFT, info: { Title: title, Author: association.name } });
    const chunks: Buffer[] = [];
    const done = new Promise<Buffer>((resolve, reject) => {
        doc.on('data', (chunk: Buffer) => chunks.push(chunk));
        doc.on('end', () => resolve(Buffer.concat(chunks)));
        doc.on('error', reject);
    });

    const bold = () => doc.font('Helvetica-Bold');
    const regular = () => doc.font('Helvetica');
    const write = (text: string, x = LEFT, width = WIDTH, align: 'left' | 'right' = 'left') =>
        doc.text(printable(text), x, doc.y, { width, align });
    const rule = () => {
        doc.moveTo(LEFT, doc.y).lineTo(RIGHT, doc.y).lineWidth(0.5).strokeColor('#999').stroke();
        doc.y += 10;
    };
    /** Change de page si ce qui suit ne tient pas. */
    const reserve = (height: number) => {
        if (doc.y + height > BOTTOM) doc.addPage();
    };

    bold().fontSize(20);
    write(title);
    regular().fontSize(10);
    write(bandName);
    if (invoice.issueDay) write(`Date d'émission : ${formatDay(invoice.issueDay)}`);
    if (invoice.serviceDay) write(`Date de la prestation : ${formatDay(invoice.serviceDay)}`);
    if (invoice.replaces) {
        bold();
        write(`Annule et remplace la facture ${invoice.replaces.number}`);
    }
    doc.y += 18;

    const top = doc.y;
    const party = (heading: string, lines: string[], x: number) => {
        doc.y = top;
        bold().fontSize(9);
        write(heading, x, 235);
        doc.y += 3;
        regular().fontSize(10);
        for (const line of lines) if (line.trim()) write(line, x, 235);
        return doc.y;
    };
    const siret = (value: string | null) => (value ? [`SIRET : ${value}`] : []);
    doc.y =
        Math.max(
            party('Émetteur', [association.name, ...association.address.split('\n'), ...siret(association.siret)], LEFT),
            party('Client', [invoice.clientName, ...invoice.clientAddress.split('\n'), ...siret(invoice.clientSiret)], 310)
        ) + 22;

    const row = (cells: [string, string, string, string]) => {
        const [description, ...numbers] = cells.map(printable) as [string, string, string, string];
        const height = doc.heightOfString(description, { width: COLUMNS.description - 10 });
        reserve(height + 12);
        const y = doc.y;
        doc.text(description, LEFT, y, { width: COLUMNS.description - 10 });
        let x = LEFT + COLUMNS.description;
        for (const [index, width] of [COLUMNS.quantity, COLUMNS.unit, COLUMNS.total].entries()) {
            doc.text(numbers[index]!, x, y, { width, align: 'right', lineBreak: false });
            x += width;
        }
        doc.y = y + height + 6;
        rule();
    };
    bold().fontSize(9);
    row(['Description', 'Quantité', 'Prix unitaire', 'Total']);
    regular().fontSize(10);
    for (const line of invoice.lines) {
        row([line.description, formatQuantity(line.quantity), formatEuros(line.unitCents), formatEuros(line.cents)]);
    }
    reserve(50);
    bold().fontSize(13);
    write(`Total à payer : ${formatEuros(invoice.cents)}`, LEFT, WIDTH, 'right');
    regular().fontSize(9);
    write(association.vatMention, LEFT, WIDTH, 'right');
    doc.y += 18;

    const section = (heading: string, lines: (string | null)[]) => {
        const kept = lines.filter((line) => line !== null && line !== '') as string[];
        if (kept.length === 0) return;
        regular().fontSize(10);
        reserve(kept.reduce((sum, line) => sum + doc.heightOfString(printable(line), { width: WIDTH }), 30));
        bold();
        write(heading);
        doc.y += 2;
        regular();
        for (const line of kept) write(line);
        doc.y += 14;
    };
    section('Conditions de paiement', [invoice.paymentDelay, invoice.latePenalty, invoice.recoveryFee]);
    section('Coordonnées bancaires', [
        association.bankName && `Banque : ${association.bankName}`,
        association.iban && `IBAN : ${association.iban}`,
        association.bic && `BIC : ${association.bic}`,
        association.iban && invoice.number && `Merci d'indiquer ${invoice.number} dans le libellé du virement.`
    ]);
    section('', [association.footer]);

    doc.end();
    return done;
}

/**
 * Les polices intégrées au format PDF ne couvrent que l'alphabet latin
 * occidental. Les autres lettres perdent leur accent, ou deviennent « ? ».
 */
export function printable(text: string): string {
    const known = /[\n\x20-\x7e\xa0-\xff€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ]/;
    return [...text.replace(/\r/g, '').replace(/[\u202f\u2009]/g, '\u00a0').normalize('NFC')]
        .map((character) => {
            if (known.test(character)) return character;
            const [base = ''] = character.normalize('NFD');
            return known.test(base) ? base : '?';
        })
        .join('');
}
