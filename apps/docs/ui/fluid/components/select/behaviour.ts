import { mountPopupKeys } from '../popup/keys';

export const mountSelectKeys = (field: HTMLElement) =>
  mountPopupKeys(field, { trigger: '[aria-haspopup=listbox]', rows: '[role=option]' });
