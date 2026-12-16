const LEXEMES =
  /\/\/[^\n\r]*|\/\*[^]*?(?:\*\/|$)|'(?:\\[^]?|[^'\\])*'?|"(?:\\[^]?|[^"\\])*"?|`(?:\\[^]?|[^`\\])*`?/g;

const blank = (text: string): string => text.replace(/[^\n\r]/g, " ");

export const normalizeSource = (source: string): string => source.replace(LEXEMES, blank);
