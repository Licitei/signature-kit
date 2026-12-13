import { untitled, lucide, type Definitions } from './data';
export const iconLibraries = ['Lucide', 'Untitled UI'] as const;
export type IconLibrary = (typeof iconLibraries)[number];
export const iconDefinitions: Readonly<Record<string, Definitions>> = {
  Lucide: lucide,
  'Untitled UI': untitled,
};
export { untitled };
export type { IconName } from './data';

export const iconStroke = (library?: string) => (library === 'Lucide' ? 'stroke-2' : 'stroke-1');
