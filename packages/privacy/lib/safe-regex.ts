import { RE2JS } from 're2js';

// Matching costs up to input length × program size, so the size is capped as well as the syntax. Realistic
// subject-id and context patterns compile to 15-100 instructions; a pattern of 200 built to keep every
// instruction busy costs about 1 s per 200 000 characters.
const maxProgramSize = 200;

/** A user pattern Pin refuses. The message is written for the person who supplied the pattern. */
export class UnsafePatternError extends Error {}

/**
 * A user-supplied pattern run by RE2 (the pure-JS re2js port): matching time is linear in the input for any
 * pattern, unlike the backtracking engine behind RegExp. The syntax is JavaScript's minus lookaround and
 * backreferences, which RE2 does not run. Built-in detectors stay on RegExp: their patterns are
 * reviewed code and use lookbehind.
 */
export class SafeRegex {
  private constructor(private re: RE2JS) {}

  /** Compiles a pattern or throws UnsafePatternError with a message fit for a 400 response. */
  static compile(source: string, options: { ignoreCase?: boolean } = {}): SafeRegex {
    const feature = linearTimeBlocker(source);
    if (feature)
      throw new UnsafePatternError(
        `This pattern uses a feature Pin cannot run in linear time (${feature}); rewrite it without it`,
      );
    let re: RE2JS;
    try {
      re = RE2JS.compile(RE2JS.translateRegExp(source), options.ignoreCase ? RE2JS.CASE_INSENSITIVE : 0);
    } catch (error) {
      throw new UnsafePatternError(`Pattern is not a valid regular expression (${syntaxReason(error)})`);
    }
    const size = re.programSize();
    if (size > maxProgramSize)
      throw new UnsafePatternError(
        `Pattern is too complex (${size} steps, limit ${maxProgramSize}); use smaller repetition counts`,
      );
    return new SafeRegex(re);
  }

  /** The refusal message for a pattern, or null when it compiles. */
  static problem(source: string, options: { ignoreCase?: boolean } = {}): string | null {
    try {
      SafeRegex.compile(source, options);
      return null;
    } catch (error) {
      if (error instanceof UnsafePatternError) return error.message;
      throw error;
    }
  }

  /** Compiled program size: the per-character cost of matching, in the worst case. */
  get size(): number {
    return this.re.programSize();
  }

  /** True when the pattern matches anywhere in the text, like RegExp.test. */
  test(text: string): boolean {
    return this.re.test(text);
  }

  /**
   * [start, end) of every match, narrowed to capture group 1 when the pattern has one and it took part.
   * Offsets are UTF-16 indices, the same as String and RegExp `d` indices.
   */
  *spans(text: string): Generator<[number, number]> {
    // The DFA answers "any match?" much faster than the capture-tracking matcher; most texts have none.
    if (!this.re.test(text)) return;
    const group = this.re.groupCount() > 0 ? 1 : 0;
    const m = this.re.matcher(text);
    while (m.find()) {
      const start = m.start(group);
      yield start < 0 ? [m.start(), m.end()] : [start, m.end(group)];
    }
  }
}

/** Lookaround or a backreference outside a character class; RE2 rejects these, but with a cryptic message. */
function linearTimeBlocker(source: string): string | null {
  let inClass = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === '\\') {
      const next = source[i + 1] ?? '';
      // \k is checked inside classes too: the JS-to-RE2 translation would turn it into a literal "k".
      if (next === 'k' || (!inClass && next >= '1' && next <= '9')) return 'backreference';
      i++;
    } else if (inClass) {
      if (ch === ']') inClass = false;
    } else if (ch === '[') {
      inClass = true;
    } else if (source.startsWith('(?=', i) || source.startsWith('(?!', i)) {
      return 'lookahead';
    } else if (source.startsWith('(?<=', i) || source.startsWith('(?<!', i)) {
      return 'lookbehind';
    }
  }
  return null;
}

// re2js messages read "error parsing regexp: <reason>: `<fragment>`"; the reason is enough.
function syntaxReason(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/^error parsing regexp: /, '').replace(/: `[\s\S]*`$/, '');
}
