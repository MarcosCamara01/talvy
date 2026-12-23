/**
 * Reads the facts in a written answer, so `talvy.benchmark.3way.mjs` can check them. A model may answer with a list, a
 * table or a sentence, and put a price before or after the name. None of that should decide who wins.
 */

const DIGITS = String.raw`\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?`;
const CODES = "USD|EUR|GBP|CAD|AUD";
const NUMBER = new RegExp(
  String.raw`(?:(?<before>(?:\b[A-Z]{1,2})?\$|[€£¥]|\b(?:${CODES})\b)\s?(?<marked>\d{1,3}(?: \d{3})+\.\d\d|${DIGITS})|(?<bare>${DIGITS}))` +
    String.raw`(?:\s?(?<after>(?:${CODES}|(?:US )?dollars?|euros?|pounds?)\b|[€£¥]))?`,
  "gi",
);
const USD = /^(?:US)?\$$|usd|dollar/i;
/** What makes a number a limit, a difference or the number of something else, such as "under $200" or "$9 cheaper". */
const OTHER_BEFORE = /\b(?:under|below|over|above|within|up to|than|vs|versus|by|saves?|(?:difference|gap)(?: of| is)?)\b\W*$/i;
const OTHER_AFTER = /^\s*(?:more|less|fewer|cheaper|higher|lower|pricier|under|below)\b/i;
const PRICE_BEFORE = /\b(?:price|costs?)(?: \(USD\))?\W*$/i;
const PER_UNIT_BEFORE = /(?:\d\s?[x×]|\beach(?: at| is| costs?)?:?|\bunit price\W*|\b(?:units?|\d+) at)\s*$/i;
const PER_UNIT_AFTER = /^\s*(?:each|apiece|per\b|[x×]\s?\d)/i;
const STOCK_BEFORE = /(?:stock|units|qty|quantity|inventory|availab\w*)(?: (?:count|level))?\W*(?:(?:is|of|are)\s+)?$/i;
const STOCK_AFTER = /^\s*(?:units?(?! sold)|items|pieces|pcs|in stock|left|available)\b/i;
const ALONE_BEFORE = /(?:^\W*|[|,;(\n]\s*|\s-\s*)$/;
const ALONE_AFTER = /^\s*(?:$|[|,;).\n]|-\s)/;
const NOT_A_PERSON = /rating|review|average|total|price|stock|star|score|keyboard|cart|breakdown|summary|overall/i;

/** Leaves the words and numbers without Markdown and typography. A list item starts with "- ", or "+ " if it had a number. */
export function readable(answer) {
  return answer
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/[\u00a0\u2009\u202f]/g, " ")
    .replace(/^([ \t]*)[*+\u2022][ \t]+/gm, "$1- ")
    .replace(/^([ \t]*)\d+[.)][ \t]+/gm, "$1+ ")
    .replace(/^#+ |[*_`]/gm, "");
}

/** Every number, with what the words around it say about it. Limits and differences are left out. */
export function numbersIn(text) {
  return [...text.matchAll(NUMBER)].flatMap((match) => {
    const { before, marked, bare, after } = match.groups;
    const digits = marked ?? bare;
    const currencies = [before, after].filter((currency) => currency !== undefined);
    const value = Number(digits.replace(/[ ,]/g, ""));
    const lead = text.slice(0, match.index);
    const rest = text.slice(match.index + match[0].length);
    if (OTHER_BEFORE.test(lead) || OTHER_AFTER.test(rest)) {
      return [];
    }
    return {
      value,
      // Without a currency, 58.95 is still a price. Ratings such as 4.8 stay below ten.
      isMoney: currencies.length > 0 || (digits.includes(".") && value >= 10) || PRICE_BEFORE.test(lead),
      isForeign: currencies.some((currency) => !USD.test(currency)),
      isPerUnit: PER_UNIT_BEFORE.test(lead) || PER_UNIT_AFTER.test(rest),
      isStock: STOCK_AFTER.test(rest) || STOCK_BEFORE.test(lead),
      isAlone: ALONE_BEFORE.test(lead) && ALONE_AFTER.test(rest),
      index: match.index,
    };
  });
}

/** The first price in USD, or the only number when nothing says what it stands for. */
export function priceIn(text) {
  const numbers = numbersIn(text);
  const price = numbers.find((number) => number.isMoney) ?? (numbers.length === 1 && numbers[0].isAlone ? numbers[0] : undefined);
  return price === undefined || price.isForeign ? undefined : price.value;
}

/** Every number that counts units in stock. Without a word for it, that is every number that stands alone. */
export function stockIn(text) {
  const counts = numbersIn(text).filter((number) => !number.isMoney && Number.isInteger(number.value));
  const labelled = counts.filter((number) => number.isStock);
  return (labelled.length > 0 ? labelled : counts.filter((number) => number.isAlone)).map((number) => number.value);
}

/** Every line that gives someone a whole number of stars, such as "Ada Lovelace: 5" or "| Ada Lovelace | 5/5 |". */
export function reviewsIn(answer) {
  return readable(answer)
    .split(/\n|[.,;:]\s+(?=\p{Lu})/u)
    .map((line) => /^[\s|+-]*([^\d:|(]+?)\s*(?:[:|(]|\s-)\s*(\d(?:\.\d+)?)(?!\d|\.\d)(?:\s?\/\s?(\d+))?/.exec(line))
    .filter((match) => match !== null && Number.isInteger(Number(match[2])) && !NOT_A_PERSON.test(match[1]))
    .map(([, reviewer, rating, outOf = "5"]) => ({ reviewer, rating: outOf === "5" ? Number(rating) : Number.NaN }));
}

function findNames(text, names) {
  const pattern = new RegExp(names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
  return [...text.matchAll(pattern)].map((match) => ({
    name: match[0],
    start: match.index,
    end: match.index + match[0].length,
  }));
}

/** Turns tables into lines such as "Name; Price $58.95; In stock 49", with the products in rows or in columns. */
function turnTables(text, names) {
  return text.replace(/(?:^[ \t]*\|.*\n?)+/gm, (table) => {
    const lines = table
      .trim()
      .split("\n")
      .map((row) => row.trim().replace(/^\||\|$/g, "").split("|").map((cell) => cell.trim()));
    const [header, ...rows] = lines.filter((cells) => !cells.every((cell) => /^:?-+:?$/.test(cell)));
    if (rows.length === 0 || rows.length + 1 === lines.length) {
      return table;
    }
    const columns = [...header.keys()].filter((column) => findNames(header[column], names).length === 1);
    const facts =
      columns.length === 0
        ? rows.map((row) => row.map((cell, i) => `${header[i] ?? ""} ${cell}`))
        : columns.map((column) => [header[column], ...rows.map((row) => `${row[0]} ${row[column]}`)]);
    return facts.map((line) => `${line.join("; ").trim()}\n`).join("");
  });
}

const listMark = (line) => /^\s*([-+]) /.exec(line)?.[1];

/**
 * Splits an answer into what it says about each product, in the order in which it names them. That is the rest of the
 * line, the lines under a name that stands alone, or the words next to it when one line names several products.
 * `intro` is the line above, such as "Out of stock:". It ends where another kind of list begins.
 */
export function aboutProducts(answer, names) {
  const mentions = [];
  let intro = "";
  let afterBlank = false;
  for (const line of turnTables(readable(answer), names).split("\n")) {
    const indent = line.search(/\S/);
    const found = findNames(line, names);
    const last = mentions.at(-1);
    if (found.length > 0 && last?.intro === intro && listMark(line) !== listMark(last.line)) {
      intro = "";
    }
    if (indent < 0) {
      afterBlank = true;
      continue;
    }
    if (found.length === 0) {
      const isUnderName =
        last?.isHeading === true && (!afterBlank || listMark(line) !== undefined || !/\d/.test(last.text));
      if (last !== undefined && (indent > last.indent || isUnderName)) {
        last.text += `\n${line}`;
      }
      intro = line;
    } else if (found.length === 1) {
      const [{ name, start, end }] = found;
      const text = `${line.slice(0, start)} ${line.slice(end)}`;
      mentions.push({ name, text, line, intro, indent, isHeading: !/\d/.test(text) });
    } else {
      const prices = numbersIn(line).filter((number) => number.isMoney);
      const isPriceFirst = prices.length > 0 && prices.at(-1).index < found.at(-1).start && prices[0].index < found[0].start;
      for (const [i, { name, start, end }] of found.entries()) {
        const text = isPriceFirst ? line.slice(found[i - 1]?.end ?? 0, start) : line.slice(end, found[i + 1]?.start);
        mentions.push({ name, text, line, intro, indent, isHeading: false });
      }
    }
    afterBlank = false;
  }
  return mentions;
}
