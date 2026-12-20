import type { CrmConnector } from "../contracts";
import { AttioClient, type AttioOptions } from "./attio";
import { AirtableClient, type AirtableOptions } from "./airtable";

export { AttioClient, CrmLookupError, CrmCreateUncertainError, CrmCreateRejectedError } from "./attio";
export type { AttioOptions, FindResult } from "./attio";
export {
  AirtableClient,
  createMonthlyCallCounter,
  DEFAULT_AIRTABLE_MONTHLY_CAP,
  FOLLOWUP_FIELDS,
  FOLLOWUPS_TABLE,
} from "./airtable";
export type { AirtableOptions, CallCounter } from "./airtable";

/** Composes the Attio and Airtable clients into the shared CrmConnector interface. */
export function createCrmConnector(opts: { attio: AttioOptions; airtable: AirtableOptions }): CrmConnector {
  const attio = new AttioClient(opts.attio);
  const airtable = new AirtableClient(opts.airtable);
  return {
    findPerson: (q) => attio.findPerson(q),
    createPerson: (p) => attio.createPerson(p),
    appendNote: (personId, note) => attio.appendNote(personId, note),
    upsertFollowUp: (f) => airtable.upsertFollowUp(f),
  };
}
