/**
 * Reads the facts in a written answer, so `talvy.benchmark.3way.mjs` can check them. A model may answer with a list, a
 * table or a sentence, and put a price before or after the name. None of that should decide who wins.
 */

const DIGITS = String.raw`\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?`;
const NUMBER = new RegExp(
  [
    String.raw`(?<before>US\$|[$€£¥]|\b(?:USD|EUR|GBP)\b)\s?(?<marked>\d{1,3}(?: \d{3})+\.\d\d|${DIGITS})`,
    String.raw`(?<bare>${DIGITS})(?:\s?(?<after>(?:USD|EUR|GBP|(?:US )?dollars?|euros?|pounds?)\b|[€£¥]))?`,
  ].join("|"),
  "gi",
);
const DIFFERENCE = /^\s*(?:more|less|fewer|cheaper|higher|lower)\b/i;
const STOCK_BEFORE = /(?:stock|units|qty|quantity|inventory|availab\w*)(?: (?:count|level))?\W*(?:(?:is|of|are)\s+)?$/i;
const STOCK_AFTER = /^\s*(?:units?|items|pieces|pcs|in stock|left|available)\b/i;
const NOT_A_PERSON = /rating|review|average|total|price|stock|star|score|keyboard|cart/i;

/** Leaves the words and numbers, whatever Markdown and typography the model put around them. */
export function readable(answer) {
  return answer
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/[\u00a0\u2009\u202f]/g, " ")
    .replace(/^([ \t]*)(?:[*+\u2022]|\d+[.)])[ \t]+/gm, "$1- ")
    .replace(/^#+ |[*_`]/gm, "");
}

/** Every number, with what the text says about it. "$120.95 more" is a difference and not a price, so it is left out. */
export function numbersIn(text) {
  return [...text.matchAll(NUMBER)].flatMap((match) => {
    const { before, marked, bare, after } = match.groups;
    const digits = marked ?? bare;
    const currency = before ?? after;
    const value = Number(digits.replace(/[ ,]/g, ""));
    const rest = text.slice(match.index + match[0].length);
    if (DIFFERENCE.test(rest)) {
      return [];
    }
    return {
      value,
      // Without a currency, 58.95 is still a price. Ratings such as 4.8 stay below ten.
      isMoney: currency !== undefined || (digits.includes(".") && value >= 10),
      isForeign: currency !== undefined && !/\$|usd|dollar/i.test(currency),
      isStock: STOCK_AFTER.test(rest) || STOCK_BEFORE.test(text.slice(0, match.index)),
      index: match.index,
    };
  });
}

/** The first price in USD, or the only number when nothing says what it stands for. */
export function priceIn(text) {
  const numbers = numbersIn(text);
  const price = numbers.find((number) => number.isMoney) ?? (numbers.length === 1 ? numbers[0] : undefined);
  return price === undefined || price.isForeign || (price.isStock && !price.isMoney) ? undefined : price.value;
}

/** Every number that counts units in stock. In a table without words, that is every number that isn't a price. */
export function stockIn(text) {
  const counts = numbersIn(text).filter((number) => !number.isMoney && Number.isInteger(number.value));
  const labelled = counts.filter((number) => number.isStock);
  return (labelled.length > 0 ? labelled : counts).map((number) => number.value);
}

/** Every line that gives someone a whole number of stars, such as "Ada Lovelace: 5" or "| Ada Lovelace | 5/5 |". */
export function reviewsIn(answer) {
  return readable(answer)
    .split(/\n|[.,;:]\s+(?=\p{Lu})/u)
    .map((line) => /^[\s|-]*([^\d:|(]+?)\s*(?:[:|(]|\s-)\s*(\d(?:\.\d+)?)(?!\d|\.\d)/.exec(line))
    .filter((match) => match !== null && Number.isInteger(Number(match[2])) && !NOT_A_PERSON.test(match[1]))
    .map(([, reviewer, rating]) => ({ reviewer, rating: Number(rating) }));
}

function findNames(text, names) {
  const pattern = new RegExp(names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
  return [...text.matchAll(pattern)].map((match) => ({
    name: match[0],
    start: match.index,
    end: match.index + match[0].length,
  }));
}

/** Turns a table that has a product in each column into one line for each product. */
function turnTables(text, names) {
  return text.replace(/(?:^[ \t]*\|.*\n?)+/gm, (table) => {
    const [header = [], ...rows] = table
      .trim()
      .split("\n")
      .map((row) => row.trim().replace(/^\||\|$/g, "").split("|").map((cell) => cell.trim()))
      .filter((cells) => !cells.every((cell) => /^[:-]*$/.test(cell)));
    const columns = [...header.keys()].filter((column) => findNames(header[column], names).length === 1);
    return columns.length < 2
      ? table
      : columns.map((column) => `${header[column]}: ${rows.map((row) => `${row[0]} ${row[column]}`).join(", ")}\n`).join("");
  });
}

/**
 * Splits an answer into what it says about each product, in the order in which it names them. That is the rest of the
 * line, the lines under a name that stands alone, or the words next to it when one line names several products.
 */
export function aboutProducts(answer, names) {
  const mentions = [];
  let intro = "";
  let afterBlank = false;
  for (const line of turnTables(readable(answer), names).split("\n")) {
    const indent = line.search(/\S/);
    const found = findNames(line, names);
    const last = mentions.at(-1);
    if (indent < 0) {
      afterBlank = true;
      continue;
    }
    if (found.length === 0) {
      const isUnderName =
        last?.isHeading === true && (!afterBlank || line.trimStart().startsWith("- ") || !/\d/.test(last.text));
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
