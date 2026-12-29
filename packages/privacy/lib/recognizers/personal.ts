import type { Recognizer } from '../types.ts';
import { scan } from './shared.ts';

const months =
  'januar|februar|märz|maerz|april|mai|juni|juli|august|september|oktober|november|dezember|january|february|march|may|june|july|october|december|jan|feb|mär|mrz|apr|jun|jul|aug|sep|sept|okt|oct|nov|dez|dec';
const date = `(?:\\d{1,2}[./-]\\d{1,2}[./-](?:\\d{4}|\\d{2})|\\d{4}-\\d{2}-\\d{2}|\\d{1,2}\\.?\\s?(?:${months})\\.?\\s?\\d{4})`;
const cue = '(?:geb(?:oren)?\\.?|geburtsdatum|geburtstag|dob|d\\.o\\.b\\.|date of birth|birth ?date|born)';
// One whitespace run before the optional separator: `\\s*[:-]?\\s*` is quadratic on a cue followed by a long run of spaces.
const birth = new RegExp(`(?<![\\p{L}])${cue}(?:\\s+(?:am|on))?\\s*(?:[:\\-]\\s*)?(${date})`, 'giu');

const street =
  '(?:[Ss]tra(?:ß|ss)e|[Ss]tr\\.|[Ww]eg|[Pp]latz|[Aa]llee|[Gg]asse|[Rr]ing|[Dd]amm|[Uu]fer|[Cc]haussee|[Ss]treet|[Rr]oad|[Aa]venue|[Ll]ane)';
// Every prefix is bounded: an unbounded `[\p{L}-]*` is quadratic on a long hyphenated run, and this runs on every prompt.
const address = new RegExp(
  [
    `(?<![\\p{L}\\p{N}])\\p{Lu}[\\p{L}-]{0,40}${street}\\s*\\d{1,4}\\s?[a-z]?(?![\\p{L}\\p{N}])`,
    `(?<![\\p{L}\\p{N}])\\p{Lu}[\\p{L}-]{2,25}\\s${street}\\s*\\d{1,4}\\s?[a-z]?(?![\\p{L}\\p{N}])`,
    `(?<![\\p{L}\\p{N}])\\d{1,4}\\s\\p{Lu}[\\p{L}-]{2,25}\\s${street}(?![\\p{L}])`,
    `(?<![\\p{L}\\p{N}])\\d{5}\\s\\p{Lu}[\\p{L}-]{2,25}(?![\\p{L}\\p{N}])`,
  ].join('|'),
  'gu',
);

const title = '(?:Herr|Herrn|Frau|Hr\\.|Fr\\.|Dr\\.|Prof\\.|Mr\\.?|Mrs\\.?|Ms\\.?)';
const person = new RegExp(
  `(?<![\\p{L}])${title}(?:\\s+(?:Dr\\.|Prof\\.|med\\.|rer\\.|nat\\.))*\\s+\\p{Lu}[\\p{L}'-]+(?:\\s+\\p{Lu}[\\p{L}'-]+)?`,
  'gu',
);

export const birthDateRecognizer: Recognizer = {
  id: 'birth-date',
  recognize: (text, rules) =>
    scan(text, birth, rules, {
      kind: 'birth-date',
      label: 'date of birth',
      confidence: 'medium',
      accept: (raw, m) => ({ start: raw.length - m[1].length, end: raw.length }),
    }),
};

export const addressRecognizer: Recognizer = {
  id: 'address',
  recognize: (text, rules) =>
    scan(text, address, rules, { kind: 'address', label: 'postal address', confidence: 'low' }),
};

// English and German pasted messages often have a labelled contact or a greeting without a title.
const namePart = String.raw`\p{Lu}[\p{L}\p{M}'’-]{1,60}`;
const nameCues = [
  String.raw`(?:[Nn]ame|[Kk]ontakt|[Cc]ontact|[Pp]atient(?:in)?|[Aa]nsprechpartner(?:in)?|[Ee]mployee|[Mm]itarbeiter(?:in)?)[ \t]*[:=][ \t]*`,
  String.raw`(?:[Mm]y name is|[Ii]ch bin|[Ii]ch hei(?:ß|ss)e|[Hh]allo|[Hh]ello|[Hh]i|[Dd]ear|[Cc]all(?:ed)?|[Ee]mail(?:ed)?|[Ss]poke with|[Kk]ontakt mit|[Pp]atient(?:in)?)[ \t]+`,
  String.raw`(?:[Bb]est regards|[Kk]ind regards|[Vv]iele Grüße|[Mm]it freundlichen Grüßen),?[ \t]*\r?\n[ \t]*`,
].join('|');
const fullName = new RegExp(
  String.raw`(?<![\p{L}\p{N}_])(?:${nameCues})(${namePart}(?:[ \t]+(?:(?:van|von|de|der|den|zu)[ \t]+){0,2}${namePart}){1,3})(?![\p{L}\p{M}])`,
  'gu',
);

export const personRecognizer: Recognizer = {
  id: 'person',
  recognize(text, rules) {
    const spec = { kind: 'person', label: 'person name', confidence: 'low' } as const;
    return [
      ...scan(text, person, rules, spec),
      ...scan(text, fullName, rules, {
        ...spec,
        accept: (raw, match) => ({ start: raw.length - match[1].length, end: raw.length }),
      }),
    ];
  },
};
