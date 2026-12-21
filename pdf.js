'use strict';

/* PDF of the current and coming bookings, written by hand so the app needs no library:
 * A4 landscape, a table like her paper list, standard Helvetica fonts.
 * Uses the helpers of app.js (dates, money, guests), only when called.
 * Inside this file y is measured from the TOP of the page. */

const PDF_W = 842;
const PDF_H = 595;
const PDF_MARGIN = 28;
const PDF_BOTTOM = PDF_H - 40;         // below this: only the footer
const PDF_SIZE = 9.5;
const PDF_LINE = 12.5;
const PDF_PAD = 5;

const PDF_COLORS = {
  text: '#2d221c', muted: '#7a6a60', accent: '#b4532a', white: '#ffffff', line: '#dccdbf',
  stripe: '#fbf6f0', soft: '#f7e7db', due: '#a8231a', paid: '#1d6b30',
};

const PDF_COLUMNS = [
  { title: 'Date', width: 82 },
  { title: 'Service', width: 70 },
  { title: 'Client / phone', width: 112 },
  { title: 'Guests', width: 82 },
  { title: 'Price', width: 56, right: true },
  { title: 'Advance', width: 56, right: true },
  { title: 'Remaining', width: 60, right: true },
  { title: 'Paid to', width: 62 },
  { title: 'Notes', width: 206 },
];

// ---------------------------------------------------------------- text and fonts

// Widths (1/1000 of the font size) of characters 32..126, from the standard font metrics.
const widths = (text) => text.split(' ').map(Number);
const PDF_REGULAR = widths('278 278 355 556 556 889 667 191 333 333 389 584 278 333 278 278 556 556 556 556 556 556 556 556 556 556 278 278 584 584 584 556 1015 667 667 722 722 667 611 778 722 278 500 667 556 833 722 778 667 778 722 667 611 722 667 944 667 667 611 278 278 278 469 556 333 556 556 500 556 556 278 556 556 222 222 500 222 833 556 556 556 556 333 500 278 556 500 722 500 500 500 334 260 334 584');
const PDF_BOLD = widths('278 333 474 556 556 889 722 238 333 333 389 584 278 333 278 278 556 556 556 556 556 556 556 556 556 556 333 333 584 584 584 611 975 722 722 722 722 667 611 778 722 278 556 722 611 833 722 778 667 778 722 667 611 722 667 944 667 667 611 333 278 333 584 556 333 556 611 556 611 556 333 611 611 278 278 556 278 889 611 611 611 611 389 556 333 611 556 778 556 556 500 389 280 389 584');

// Characters of the PDF's Western encoding that sit elsewhere than in Unicode.
const PDF_SPECIAL = { '€': 128, '…': 133, '‘': 145, '’': 146, '“': 147, '”': 148, '•': 149, '–': 150, '—': 151 };

/** Text -> one byte per character, as the font can show it. Emojis are left out, unknown letters become '?'. */
function pdfEncode(text) {
  let out = '';
  for (const ch of String(text).normalize('NFC')) {
    const code = ch.codePointAt(0);
    if ((code >= 32 && code <= 126) || (code >= 160 && code <= 255)) out += ch;
    else if (PDF_SPECIAL[ch]) out += String.fromCharCode(PDF_SPECIAL[ch]);
    else if (/\s/.test(ch)) out += ' ';
    else if (!/[\p{Extended_Pictographic}\p{M}‍\u{1f1e6}-\u{1f1ff}\u{1f3fb}-\u{1f3ff}]/u.test(ch)) {
      const plain = ch.normalize('NFKD').replace(/\p{M}/gu, '');
      out += /^[ -~]+$/.test(plain) ? plain : '?';
    }
  }
  return out;
}

function pdfWidth(encoded, size, bold) {
  const table = bold ? PDF_BOLD : PDF_REGULAR;
  let total = 0;
  for (const ch of encoded) {
    let code = ch.charCodeAt(0);
    if (code === 133 || code === 151) { total += 1000; continue; }
    if (code > 126) code = ch.normalize('NFD').charCodeAt(0);       // accented letter: width of the letter
    total += table[code - 32] || 556;
  }
  return (total * size) / 1000;
}

/** Splits text into encoded lines not wider than `max`. Long words are cut. */
function pdfWrap(text, max, size, bold) {
  const lines = [];
  for (const paragraph of String(text).split(/\r?\n/)) {
    let line = '';
    for (let word of pdfEncode(paragraph).split(' ').filter(Boolean)) {
      const joined = line ? line + ' ' + word : word;
      if (pdfWidth(joined, size, bold) <= max) { line = joined; continue; }
      if (line) lines.push(line);
      while (pdfWidth(word, size, bold) > max && word.length > 1) {
        let cut = word.length - 1;
        while (cut > 1 && pdfWidth(word.slice(0, cut), size, bold) > max) cut--;
        lines.push(word.slice(0, cut));
        word = word.slice(cut);
      }
      line = word;
    }
    if (line) lines.push(line);
  }
  return lines;
}

// ---------------------------------------------------------------- drawing

const pdfRGB = (hex) => [1, 3, 5].map((i) => (parseInt(hex.slice(i, i + 2), 16) / 255).toFixed(3)).join(' ');
const pdfString = (encoded) => `(${encoded.replace(/[\\()]/g, '\\$&')})`;

function pdfRect(page, x, y, width, height, color) {
  page.push(`${pdfRGB(color)} rg ${x} ${(PDF_H - y - height).toFixed(2)} ${width} ${height.toFixed(2)} re f`);
}

function pdfRule(page, y, color) {
  const py = (PDF_H - y).toFixed(2);
  page.push(`${pdfRGB(color)} RG 0.6 w ${PDF_MARGIN} ${py} m ${PDF_W - PDF_MARGIN} ${py} l S`);
}

/** `line` = {text (encoded), size, bold, color}; y is the baseline. */
function pdfText(page, x, y, line) {
  page.push(`BT /${line.bold ? 'F2' : 'F1'} ${line.size} Tf ${pdfRGB(line.color)} rg `
    + `${x.toFixed(2)} ${(PDF_H - y).toFixed(2)} Td ${pdfString(line.text)} Tj ET`);
}

function pdfLabel(page, x, y, text, size, bold, color, alignRight) {
  const encoded = pdfEncode(text);
  const left = alignRight ? x - pdfWidth(encoded, size, bold) : x;
  pdfText(page, left, y, { text: encoded, size, bold, color });
}

/** Assembles the file: catalog, page list, two fonts, title, then page + content for every page. */
function pdfAssemble(pages, title) {
  const font = (name) => `<< /Type /Font /Subtype /Type1 /BaseFont /${name} /Encoding /WinAnsiEncoding >>`;
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '', font('Helvetica'), font('Helvetica-Bold'),
    `<< /Title ${pdfString(pdfEncode(title))} >>`];
  const kids = pages.map((ops) => {
    const number = objects.length + 1;
    const content = ops.join('\n');
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PDF_W} ${PDF_H}] `
      + `/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${number + 1} 0 R >>`);
    objects.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    return `${number} 0 R`;
  });
  objects[1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${kids.length} >>`;
  let out = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n';
  const offsets = objects.map((body, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
    + offsets.map((at) => `${String(at).padStart(10, '0')} 00000 n \n`).join('')
    + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info 5 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Uint8Array.from(out, (ch) => ch.charCodeAt(0));
}

// ---------------------------------------------------------------- table

/** A cell is a list of parts {text, bold, color}; each part starts on its own line. */
function pdfCell(parts, width) {
  return parts.filter((p) => p && p.text).flatMap((p) => pdfWrap(p.text, width - 2 * PDF_PAD, PDF_SIZE, p.bold)
    .map((text) => ({ text, size: PDF_SIZE, bold: Boolean(p.bold), color: p.color || PDF_COLORS.text })));
}

const pdfRowLines = (cells) => Math.max(1, ...cells.map((c) => c.length));
const pdfRowHeight = (cells) => pdfRowLines(cells) * PDF_LINE + 2 * PDF_PAD;

function pdfDrawCells(page, y, cells) {
  let x = PDF_MARGIN;
  PDF_COLUMNS.forEach((column, i) => {
    (cells[i] || []).forEach((line, n) => {
      const left = column.right ? x + column.width - PDF_PAD - pdfWidth(line.text, line.size, line.bold) : x + PDF_PAD;
      pdfText(page, left, y + PDF_PAD + PDF_SIZE + n * PDF_LINE - 1, line);
    });
    x += column.width;
  });
}

/** Keeps the pages and the position, and repeats the column titles on every new page. */
function pdfTable(subtitle) {
  const pages = [];
  const width = PDF_W - 2 * PDF_MARGIN;
  let page = null;
  let y = 0;

  function newPage() {
    page = [];
    pages.push(page);
    y = PDF_MARGIN;
    if (pages.length === 1) {
      pdfLabel(page, PDF_MARGIN, y + 18, "Shubby's Villa – Bookings", 20, true, PDF_COLORS.accent);
      pdfLabel(page, PDF_MARGIN, y + 36, subtitle, 10.5, false, PDF_COLORS.muted);
      pdfLabel(page, PDF_W - PDF_MARGIN, y + 36, 'Money in TZS, K = thousand', 10.5, false, PDF_COLORS.muted, true);
      y += 48;
    }
    pdfRect(page, PDF_MARGIN, y, width, PDF_LINE + 2 * PDF_PAD, PDF_COLORS.accent);
    pdfDrawCells(page, y, PDF_COLUMNS.map((c) => [{ text: c.title, size: PDF_SIZE, bold: true, color: PDF_COLORS.white }]));
    y += PDF_LINE + 2 * PDF_PAD;
  }

  const room = () => PDF_BOTTOM - y;

  function heading(text) {
    pdfLabel(page, PDF_MARGIN + PDF_PAD, y + 18, text, 12.5, true, PDF_COLORS.accent);
    y += 25;
    pdfRule(page, y, PDF_COLORS.accent);
  }

  /** Draws a row. A row that does not fit moves to the next page; a huge one is split. */
  function row(cells, fill, continued) {
    const fullPage = PDF_BOTTOM - PDF_MARGIN - 60;
    let rest = cells;
    while (pdfRowHeight(rest) > room()) {
      const fits = Math.floor((room() - 2 * PDF_PAD) / PDF_LINE);
      if (pdfRowHeight(rest) > fullPage && fits > 0) {
        draw(rest.map((c) => c.slice(0, fits)), fill);
        rest = rest.map((c) => c.slice(fits));
      }
      newPage();
      if (continued) heading(continued);
    }
    draw(rest, fill);
  }

  function draw(cells, fill) {
    const height = pdfRowHeight(cells);
    if (fill) pdfRect(page, PDF_MARGIN, y, width, height, fill);
    pdfDrawCells(page, y, cells);
    y += height;
    pdfRule(page, y, PDF_COLORS.line);
  }

  /** Starts a month: the title never stays alone at the bottom of a page. */
  function month(title, firstRow) {
    if (25 + Math.min(pdfRowHeight(firstRow), 100) > room()) newPage();
    heading(title);
  }

  function finish(title) {
    pages.forEach((ops, i) => {
      pdfLabel(ops, PDF_MARGIN, PDF_H - 18, "Shubby's Villa · private: contains client details", 8.5, false, PDF_COLORS.muted);
      pdfLabel(ops, PDF_W - PDF_MARGIN, PDF_H - 18, `Page ${i + 1} of ${pages.length}`, 8.5, false, PDF_COLORS.muted, true);
    });
    return pdfAssemble(pages, title);
  }

  newPage();
  return { row, month, finish };
}

// ---------------------------------------------------------------- the bookings report

function pdfBookingCells(b, today) {
  const muted = (text) => ({ text, color: PDF_COLORS.muted });
  const days = dayCount(b);
  const now = b.startDate <= today && today <= endOf(b);
  let advance = [];
  let remaining = [];
  if (isCancelled(b)) {                // worth only its advance: the price column says so, nothing is due
    advance = [{ text: shortMoney(b.advance || 0) }];
    remaining = [muted('–')];
  } else if (b.price !== null) {
    advance = [b.advance === null ? muted('not noted') : { text: shortMoney(b.advance) }];
    const due = dueOf(b);
    remaining = [due > 0 ? { text: shortMoney(due), bold: true, color: PDF_COLORS.due }
      : { text: 'Paid', bold: true, color: PDF_COLORS.paid }];
  } else if (b.advance !== null) {
    advance = [{ text: shortMoney(b.advance) }];
  }
  const parts = [
    // No year in the date: the month title above the row has it.
    [{ text: rangeLabel(b).replace(/ \d{4}$/, ''), bold: true }, days > 1 ? muted(`${days} nights`) : null,
      now ? { text: days > 1 ? 'NOW' : 'TODAY', bold: true, color: PDF_COLORS.accent } : null],
    [{ text: b.service }],
    [{ text: b.clientName || '(no name)', bold: true }, { text: b.phone }],
    [{ text: guestsLabel(b) }],
    [isCancelled(b) ? { text: 'Cancelled', bold: true, color: PDF_COLORS.muted } : { text: b.price === null ? '' : shortMoney(b.price) }],
    advance,
    remaining,
    [{ text: b.paidTo }],
    [{ text: b.notes }],
  ];
  return parts.map((cell, i) => pdfCell(cell, PDF_COLUMNS[i].width));
}

function pdfTotalCells(label, list) {
  const sum = (get) => shortMoney(list.reduce((total, b) => total + (get(b) || 0), 0));
  const bold = (text, i, color) => pdfCell([{ text, bold: true, color }], PDF_COLUMNS[i].width);
  // The label may use the first four columns, which are empty in a total row.
  const wide = PDF_COLUMNS.slice(0, 4).reduce((total, c) => total + c.width, 0);
  return [pdfCell([{ text: label, bold: true }], wide), [], [], [],
    bold(sum(priceOf), 4), bold(sum((b) => b.advance), 5), bold(sum(dueOf), 6, PDF_COLORS.due), [], []];
}

/** The whole file. `list` = the current and coming bookings, sorted by date. */
function bookingsPdf(list, now = new Date()) {
  const today = todayStr();
  const time = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
  const table = pdfTable(`Current and coming bookings (${list.length}) · as of ${dayLabel(today, true)}, ${time}`);
  const months = unique(list.map((b) => b.startDate.slice(0, 7)));
  for (const month of months) {
    const inMonth = list.filter((b) => b.startDate.startsWith(month));
    const rows = inMonth.map((b) => pdfBookingCells(b, today));
    table.month(monthName(month), rows[0]);
    rows.forEach((cells, i) => table.row(cells, i % 2 ? PDF_COLORS.stripe : null, `${monthName(month)} (continued)`));
    table.row(pdfTotalCells(`Total ${monthName(month)}`, inMonth), PDF_COLORS.soft, `${monthName(month)} (continued)`);
  }
  if (months.length > 1) {
    table.month('All listed bookings', pdfTotalCells('Total', list));
    table.row(pdfTotalCells('Total', list), PDF_COLORS.soft);
  }
  return table.finish(`Shubby's Villa bookings ${today}`);
}
