export const isLcsc = (supplier: string) => /^(LCSC|立创商城)$/i.test(supplier.trim());

export function lcscCode(input: string) {
  const code = input.trim();
  return /^[CcＣｃ][0-9０-９]{3,}$/.test(code) ? code.normalize('NFKC').toUpperCase() : '';
}
