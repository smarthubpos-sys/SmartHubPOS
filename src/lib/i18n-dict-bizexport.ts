/** Texts of the per-business backup window (sw = Kiswahili, en = English). */
export const BIZBACKUP_DICT: Record<string, { sw: string; en: string }> = {
  "Backup ya kila biashara": { sw: "Backup ya kila biashara", en: "Backup of each business" },
  "Pakua data zote za biashara moja kwenye faili moja: mauzo, manunuzi, malipo, wateja, bidhaa, stock, watumiaji, hesabu, mishahara na kila kitu kingine, hadi senti ya mwisho. Password, sessions na PIN za watumiaji hazimo kwenye faili.": { sw: "Pakua data zote za biashara moja kwenye faili moja: mauzo, manunuzi, malipo, wateja, bidhaa, stock, watumiaji, hesabu, mishahara na kila kitu kingine, hadi senti ya mwisho. Password, sessions na PIN za watumiaji hazimo kwenye faili.", en: "Download all the data of one business in a single file: sales, purchases, payments, customers, products, stock, users, accounts, payroll and everything else, down to the last cent. Passwords, sessions and user PINs are not in the file." },
  "Pakua backup": { sw: "Pakua backup", en: "Download backup" },
  "Inapakua…": { sw: "Inapakua…", en: "Downloading…" },
  "Inapakua {0} ({1}/{2}) — mistari {3}": { sw: "Inapakua {0} ({1}/{2}) — mistari {3}", en: "Downloading {0} ({1}/{2}) — {3} rows" },
  "Backup ya {0} imepakuliwa: tables {1}, mistari {2}.": { sw: "Backup ya {0} imepakuliwa: tables {1}, mistari {2}.", en: "Backup of {0} downloaded: {1} tables, {2} rows." },
  "Faili: {0}. Ukaguzi: invoices {1}, malipo ya wateja {2}, matumizi {3}.": { sw: "Faili: {0}. Ukaguzi: invoices {1}, malipo ya wateja {2}, matumizi {3}.", en: "File: {0}. Check: {1} invoices, {2} customer payments, {3} expenses." },
  "Jumla ya invoices: {0} TZS": { sw: "Jumla ya invoices: {0} TZS", en: "Invoice total: {0} TZS" },
  "Jumla ya malipo ya wateja: {0} TZS": { sw: "Jumla ya malipo ya wateja: {0} TZS", en: "Customer payments total: {0} TZS" },
  "Jumla ya matumizi: {0} TZS": { sw: "Jumla ya matumizi: {0} TZS", en: "Expenses total: {0} TZS" },
  "Kwa matokeo sahihi, pakua wakati biashara haiuzi (au baada ya kufunga siku). Mauzo yanayoingia wakati wa kupakua hayawezi kuingia kwenye faili hili.": { sw: "Kwa matokeo sahihi, pakua wakati biashara haiuzi (au baada ya kufunga siku). Mauzo yanayoingia wakati wa kupakua hayawezi kuingia kwenye faili hili.", en: "For an exact result, download while the business is not selling (or after closing the day). Sales entered while downloading may not be in this file." },
  "Hakuna biashara bado.": { sw: "Hakuna biashara bado.", en: "No businesses yet." },
  "Backup imeshindikana: {0}": { sw: "Backup imeshindikana: {0}", en: "Backup failed: {0}" },
  "Backup imekwama kwenye {0}: ukurasa haukusogea.": { sw: "Backup imekwama kwenye {0}: ukurasa haukusogea.", en: "Backup stopped at {0}: the page did not move forward." },
};
