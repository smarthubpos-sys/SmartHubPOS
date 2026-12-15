/**
 * What a backup of one business contains. Plain data only (no database or server imports), so the Super Admin screen
 * and the Convex functions read the very same lists.
 */

/** Tables that carry the business id and have an index whose FIRST field is `tenantId`. */
export const DIRECT_TABLES: ReadonlyArray<{ table: string; index: string }> = [
  { table: "subscriptionPayments", index: "by_tenant" }, { table: "branches", index: "by_tenant" },
  { table: "tenantSettings", index: "by_tenant" }, { table: "users", index: "by_scope" }, { table: "roles", index: "by_tenant_name" },
  { table: "statsTotals", index: "by_tenant" }, { table: "statsDaily", index: "by_tenant_date" }, { table: "statsJobs", index: "by_tenant" },
  { table: "companySettings", index: "by_tenant" }, { table: "financialPeriods", index: "by_scope" }, { table: "productGroups", index: "by_scope" },
  { table: "unitsOfMeasure", index: "by_scope" }, { table: "productionRecipes", index: "by_tenant" }, { table: "productionBatches", index: "by_scope" },
  { table: "products", index: "by_scope" }, { table: "suppliers", index: "by_scope" }, { table: "salesSequences", index: "by_scope" },
  { table: "purchaseSequences", index: "by_scope" }, { table: "purchases", index: "by_tenant_date" }, { table: "purchaseOrders", index: "by_scope" },
  { table: "goodsReceivedNotes", index: "by_scope" }, { table: "supplierPayments", index: "by_scope" }, { table: "purchaseReturns", index: "by_scope" },
  { table: "clients", index: "by_scope" }, { table: "invoices", index: "by_tenant_date" }, { table: "customerBills", index: "by_scope" },
  { table: "customerPayments", index: "by_scope" }, { table: "salesReturns", index: "by_scope" }, { table: "warehouses", index: "by_tenant" },
  { table: "warehouseStock", index: "by_tenant" }, { table: "warehouseMovements", index: "by_tenant_date" }, { table: "stockTransfers", index: "by_tenant" },
  { table: "stockTransferLines", index: "by_tenant" }, { table: "stockMovements", index: "by_scope" }, { table: "stockLots", index: "by_scope" },
  { table: "stockSerials", index: "by_scope" }, { table: "stockAdjustments", index: "by_scope" }, { table: "employees", index: "by_scope" },
  { table: "attendance", index: "by_scope" }, { table: "payrollPeriods", index: "by_scope" }, { table: "payrollRecords", index: "by_scope" },
  { table: "workSchedules", index: "by_scope" }, { table: "offDays", index: "by_scope" }, { table: "attendanceRules", index: "by_scope" },
  { table: "accounts", index: "by_tenant_code" }, { table: "journalEntries", index: "by_tenant_ref" }, { table: "journalLines", index: "by_scope" },
  { table: "expenses", index: "by_scope" }, { table: "directorFunds", index: "by_scope" }, { table: "reportRuns", index: "by_tenant" },
  { table: "auditLogs", index: "by_scope" }, { table: "paymentMethods", index: "by_scope" }, { table: "appSettings", index: "by_scope" },
  { table: "capitalReceipts", index: "by_scope" }, { table: "bills", index: "by_scope" }, { table: "expenseCategories", index: "by_tenant" },
  { table: "billPayments", index: "by_scope" }, { table: "leaveRequests", index: "by_scope" }, { table: "biometricCredentials", index: "by_scope" },
  { table: "waiterOrders", index: "by_scope_status" }, { table: "waiterCollections", index: "by_tenant_date" }, { table: "supportTickets", index: "by_scope" },
  { table: "attendanceDevices", index: "by_tenant" }, { table: "devicePunches", index: "by_tenant_code_time" },
];

/** Tables with no business id of their own: found through the parent row they belong to (`field` = the parent id, `index` finds the children). */
export const CHILD_TABLES: ReadonlyArray<{ table: string; parent: string; field: string; index: string }> = [
  { table: "purchaseLines", parent: "purchases", field: "purchaseId", index: "by_purchase" },
  { table: "purchaseOrderLines", parent: "purchaseOrders", field: "orderId", index: "by_order" },
  { table: "grnLines", parent: "goodsReceivedNotes", field: "grnId", index: "by_grn" },
  { table: "purchaseReturnLines", parent: "purchaseReturns", field: "returnId", index: "by_return" },
  { table: "invoiceLines", parent: "invoices", field: "invoiceId", index: "by_invoice" },
  { table: "salesReturnLines", parent: "salesReturns", field: "returnId", index: "by_return" },
  { table: "purchasePriceHistory", parent: "products", field: "productId", index: "by_product" },
  { table: "stockLotAllocations", parent: "products", field: "productId", index: "by_product" },
];

/** Tables that are deliberately not part of a business backup. */
export const EXCLUDED_TABLES: Readonly<Record<string, string>> = {
  tenants: "exported separately as the business record itself",
  announcements: "Super Admin broadcasts, not business data",
  rateLimits: "temporary throttling counters",
  pinLoginGuard: "temporary sign-in throttling",
  biometricChallenges: "temporary one-time challenges",
  notificationReads: "only remembers which alerts a user has opened",
};

/** Fields that are secrets: the database holds only one-way hashes of them, and a backup file must not carry even those. */
export const SECRET_FIELDS: Readonly<Record<string, readonly string[]>> = {
  tenants: ["createdByToken"],
  users: ["pinHash", "pinLookup", "pinFailedAttempts", "pinLockedUntil"],
  attendanceDevices: ["secretHash"],
};

/** Amount fields summed into the control totals written into the backup, so the file can be checked against the screens afterwards. */
export const CONTROL_FIELDS: Readonly<Record<string, readonly string[]>> = {
  invoices: ["subtotal", "discount", "taxAmount", "total", "amountPaid", "outstanding"],
  customerPayments: ["amount"],
  purchases: ["subtotal", "discount", "additionalCharges", "taxAmount", "total", "amountPaid", "outstanding"],
  supplierPayments: ["amount"],
  expenses: ["amount"],
  billPayments: ["amount"],
  directorFunds: ["amount"],
  capitalReceipts: ["amount"],
};

/** Every step of one business backup, in the order the file is written. */
export function backupSteps() {
  return [
    { table: "tenants", kind: "tenant" as const },
    ...DIRECT_TABLES.map((d) => ({ table: d.table, kind: "direct" as const })),
    ...CHILD_TABLES.map((c) => ({ table: c.table, kind: "child" as const })),
  ];
}
