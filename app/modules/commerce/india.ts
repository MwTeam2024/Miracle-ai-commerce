import { CommerceError } from "./errors";
import { indianMobile } from "../security/identity";

// Cash on Delivery addresses (India). Ported from miracle-ai-shopping-agent/app/agent/agent.server.js.

export const STATES: [string, string][] = [
  ["AN", "Andaman and Nicobar Islands"], ["AP", "Andhra Pradesh"], ["AR", "Arunachal Pradesh"],
  ["AS", "Assam"], ["BR", "Bihar"], ["CH", "Chandigarh"], ["CG", "Chhattisgarh"],
  ["DN", "Dadra and Nagar Haveli"], ["DD", "Daman and Diu"], ["DL", "Delhi"], ["GA", "Goa"],
  ["GJ", "Gujarat"], ["HR", "Haryana"], ["HP", "Himachal Pradesh"], ["JK", "Jammu and Kashmir"],
  ["JH", "Jharkhand"], ["KA", "Karnataka"], ["KL", "Kerala"], ["LA", "Ladakh"], ["LD", "Lakshadweep"],
  ["MP", "Madhya Pradesh"], ["MH", "Maharashtra"], ["MN", "Manipur"], ["ML", "Meghalaya"],
  ["MZ", "Mizoram"], ["NL", "Nagaland"], ["OR", "Odisha"], ["PY", "Puducherry"], ["PB", "Punjab"],
  ["RJ", "Rajasthan"], ["SK", "Sikkim"], ["TN", "Tamil Nadu"], ["TS", "Telangana"], ["TR", "Tripura"],
  ["UP", "Uttar Pradesh"], ["UK", "Uttarakhand"], ["WB", "West Bengal"],
];
export const STATE_NAMES: Record<string, string> = Object.fromEntries(STATES);

const norm = (s: unknown) => String(s ?? "").toLowerCase().replace(/[^a-z]/g, "");
const STATE_LOOKUP = new Map<string, string>([
  ...STATES.map(([code]) => [norm(code), code] as [string, string]),
  ...STATES.map(([code, name]) => [norm(name), code] as [string, string]),
  ["orissa", "OR"], ["od", "OR"], ["uttaranchal", "UK"], ["ut", "UK"], ["tg", "TS"], ["ct", "CG"],
  ["pondicherry", "PY"], ["newdelhi", "DL"], ["nctofdelhi", "DL"], ["nctdelhi", "DL"],
  ["jammukashmir", "JK"], ["andamannicobar", "AN"], ["dadranagarhaveli", "DN"],
  ["dadraandnagarhavelianddamananddiu", "DN"],
]);
/** State code by name, code or common alias, keyed by the name in lower case letters only ("tamilnadu"). */
export const STATE_CODE_BY_KEY: Record<string, string> = Object.fromEntries(STATE_LOOKUP);

export type CodDetailsInput = {
  name?: unknown;
  phone?: unknown;
  address?: unknown;
  city?: unknown;
  state?: unknown;
  pincode?: unknown;
  email?: unknown;
};

export type IndianAddress = {
  firstName: string;
  lastName: string;
  phone: string; // +91XXXXXXXXXX
  phoneDigits: string; // 91XXXXXXXXXX
  phoneMasked: string;
  address1: string;
  city: string;
  stateCode: string;
  stateName: string;
  zip: string;
  email: string;
};

const bad = (field: string, message: string) =>
  new CommerceError("INVALID", message, `cod_details.${field} is not valid: ask the buyer again`);

export function checkIndianAddress(raw: CodDetailsInput | undefined): IndianAddress {
  const a = raw ?? {};
  const name = String(a.name ?? "").trim().replace(/\s+/g, " ");
  const mobile = indianMobile(a.phone);
  const address1 = String(a.address ?? "").trim().replace(/\s+/g, " ");
  const city = String(a.city ?? "").trim();
  const stateCode = STATE_LOOKUP.get(norm(a.state));
  const zip = String(a.pincode ?? "").replace(/\s/g, "");
  const emailRaw = String(a.email ?? "").trim();

  if (name.length < 2 || name.length > 60) throw bad("name", "Please give the full name (2 to 60 letters).");
  if (!mobile) throw bad("phone", "Please give a 10-digit Indian mobile number.");
  if (address1.length < 5 || address1.length > 120) throw bad("address", "Please give the house number, street and area.");
  if (city.length < 2 || city.length > 50) throw bad("city", "Please give the city.");
  if (!stateCode) throw bad("state", "Please give the state (for example Punjab or Delhi).");
  if (!/^[1-9]\d{5}$/.test(zip)) throw bad("pincode", "Please give the 6-digit pincode.");
  if (!emailRaw) throw bad("email", "Please give the email address.");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailRaw)) throw bad("email", "That email address does not look right.");

  const [firstName, ...rest] = name.split(" ");
  return {
    firstName,
    lastName: rest.join(" "),
    phone: `+91${mobile}`,
    phoneDigits: `91${mobile}`,
    phoneMasked: `+91 ******${mobile.slice(-4)}`,
    address1,
    city,
    stateCode,
    stateName: STATE_NAMES[stateCode],
    zip,
    email: emailRaw.toLowerCase(),
  };
}
