import { format, type ComputedDocument } from './billing-math';
import type { BillingCustomer, BillingOrganization } from './types';

export type SalesDocumentKind = 'invoice' | 'credit-note';

export const DOCUMENT_TYPES: Record<SalesDocumentKind, string> = {
  invoice: 'Invoice',
  'credit-note': 'CreditNote',
};

export interface DraftInput {
  kind: SalesDocumentKind;
  organization: BillingOrganization;
  customer: BillingCustomer;
  computed: ComputedDocument;
  vatIncluded: boolean;
  /** Calendar days, at UTC midnight. */
  date: Date;
  dueDate: Date | null;
  /** Free text above the lines. */
  topComment?: string;
  /** Free text below the totals; defaults to the organization's footer. */
  footer?: string;
  purchaseOrderReference?: string;
  /** An existing draft to overwrite, for /save. */
  documentId?: string;
}

/** The day as the billing host's date fields read it, with no time zone to shift it. */
function day(date: Date): string {
  return `${date.toISOString().slice(0, 10)}T00:00:00`;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/** A per-language text from the organization's settings, stored as contentFR, contentNL, … */
function localized(texts: unknown, language: string): string | null {
  if (!texts || typeof texts !== 'object') return null;
  return text((texts as Record<string, unknown>)[`content${language.toUpperCase()}`]);
}

/**
 * The body the desktop app posts to create or save a draft sales document
 * (BillingDocumentParametersModel). The server stores amounts as sent, so they
 * come from computeDocument, which mirrors the app's arithmetic.
 */
export function buildDraftPayload(input: DraftInput): Record<string, unknown> {
  const { organization: org, customer, computed } = input;
  const language = text(customer.LanguageCode) ?? org.defaultLanguageCode ?? 'fr';
  const footer =
    input.footer ??
    localized(input.kind === 'invoice' ? org.invoiceFooter : org.creditNoteFooter, language) ??
    text(input.kind === 'invoice' ? org.defaultInvoiceText : org.defaultCreditNoteText);

  const due = input.dueDate;
  return {
    BillingDocumentId: input.documentId ?? null,
    OrganizationId: org.id,
    // The organization's main profile has no ID.
    ProfileId: null,
    CustomerId: customer.Id,
    DocumentType: DOCUMENT_TYPES[input.kind],
    BillingDocumentStatus: 'Draft',
    // Numbers and payment references are assigned when the draft is sent.
    DocumentNumber: null,
    Communication: null,
    CommunicationType: 'Vcs',

    CreationDate: day(input.date),
    CreationDateYear: input.date.getUTCFullYear(),
    CreationDateMonth: input.date.getUTCMonth() + 1,
    CreationDateDay: input.date.getUTCDate(),
    DueDate: due ? day(due) : null,
    DueDateYear: due ? due.getUTCFullYear() : null,
    DueDateMonth: due ? due.getUTCMonth() + 1 : null,
    DueDateDay: due ? due.getUTCDate() : null,
    SendDate: null,

    ReceiverCompanyName: customer.Name,
    ReceiverCompanyName2: customer.Name2 ?? null,
    ReceiverAddress1: customer.Address1 ?? null,
    ReceiverAddress2: customer.Address2 ?? null,
    ReceiverZipCode: customer.ZipCode ?? null,
    ReceiverLocality: customer.Locality ?? null,
    ReceiverCountryCode: customer.CountryCode ?? 'BE',
    ReceiverVatNumber: customer.VatNumber ?? null,
    ReceiverEmailAddress: customer.EmailAddress ?? null,
    ReceiverPhoneNumber: customer.PhoneNumber ?? null,
    AdditionalEmails: customer.AdditionalEmails ?? null,

    SenderCompanyName: org.name,
    SenderAddress1: org.address1,
    SenderAddress2: org.address2,
    SenderZipCode: org.zipCode,
    SenderLocality: org.locality,
    SenderVatNumber: org.vatNumber,
    SenderEstablishmentNumber: org.establishmentNumber,
    SenderPhoneNumber: org.phone,
    SenderEmailAddress: org.email?.trim() ?? null,
    ReplyToEmail: org.replyToEmail?.trim() ?? null,

    Iban: org.iban,
    Bic: org.bic,
    BankLabel: org.bankLabel,
    AdditionalBankAccounts: org.additionalBankAccounts ?? [],
    CurrencyCode: org.currencyCode ?? 'EUR',
    Language: language,
    CustomerLanguage: language,

    IsVatIncluded: input.vatIncluded,
    DiscountEnabled: false,
    HasDiscount: computed.lines.some((line) => line.discountAmount !== null),
    IntermediateAmount: format(computed.totalWithoutVat, 2),
    TotalTax: format(computed.totalTax, 2),
    FinalAmount: format(computed.totalWithVat, 2),
    AdvancePayment: null,
    TotalToPay: null,
    DocumentRows: computed.lines.map((line) => ({
      OriginalArticleId: null,
      // Falco's own invoices carry the line text as the article reference.
      ArticleReference: line.input.label,
      ArticleDescription: line.input.details ?? null,
      VatRate: format(line.vatRate, 4),
      Quantity: format(line.input.quantity, 4),
      Unit: line.input.unit ?? null,
      UnitPriceWithVat: format(line.unitPriceWithVat, 4),
      UnitPriceWithoutVat: format(line.unitPriceWithoutVat, 4),
      TotalAmount: format(line.amountWithoutVat, 2),
      TotalAmountWithVat: format(line.amountWithVat, 2),
      DiscountRate: line.input.discountPercent ? format(line.input.discountPercent, 2) : null,
      DiscountAmount: line.discountAmount !== null ? format(line.discountAmount, 2) : null,
      RowType: 'Article',
      Title: null,
      Comment: null,
      TotalSum: null,
      IndentCount: 0,
      CostSectionCode: null,
      AccountSearchKey: null,
      // Keep one-off lines out of the article catalogue.
      DoNotSaveArticle: true,
    })),
    VatRows: computed.vatEntries.map((entry) => ({
      VatRate: format(entry.vatRate, 4),
      BaseAmount: format(entry.base, 2),
      TaxAmount: format(entry.tax, 2),
      TotalAmount: format(entry.base + entry.tax, 2),
    })),

    TopComment: input.topComment ?? null,
    MainComment: null,
    CustomText: footer,
    CustomLegalText: null,
    CustomerMemo: null,
    PersonalNote: null,
    DocumentLabel: null,
    PurchaseOrderReference: input.purchaseOrderReference ?? null,
    HasGoods: true,
    HasServices: true,
    ExonerationType: null,
    NeedReducedVatCertificate: false,
    PaymentStatus: null,
    CostSectionCode: null,
    RecurringInvoiceTemplateId: null,
    AttachedFileIds: [],
    AttachedFiles: [],

    LogoId: org.logoId ?? null,
    LogoSize: org.logoId ? (org.logoSize ?? 100) : undefined,
    FooterLogoId: org.footerLogoId ?? null,
    Color: org.color ?? null,
    ShowCountry: !!org.showCountry,
    ShowArticleUnit: !!org.showArticleUnit,
    ShowPeriod: !!org.showPeriod,
    ShowCustomerPhone: !!org.showCustomerPhone,
    ShowFooterLogo: !!org.showFooterLogo,
    DisableVat: !!org.disableVat,
    DisableTotalArea: !!org.disableTotalArea,
    DisableQuantity: !!org.disableQuantity,
    // Credit notes carry no payment details, as in the app.
    DisablePaymentInfo: input.kind === 'credit-note' ? true : !!org.disablePaymentInfo,
    FooterFrequency: org.footerFrequency ?? 'None',
    HideArticlePrice: !!org.hideArticlePrice,
    HideArticleReference: !!org.hideArticleReference,
    PeriodStartDate: null,
    PeriodEndDate: null,
    IsPartialPaymentFinalInvoice: false,
    IsIntermediaryInvoice: false,
    MasterEstimateId: null,
    MasterProformaId: null,
  };
}
