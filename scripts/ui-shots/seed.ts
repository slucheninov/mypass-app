// The fictitious vault of the screenshot lab: about 40 entries that look like a real person's
// vault. Every name, address, number and secret is invented; card numbers are the published test
// numbers of the card networks. Cyrillic text is written as escapes (repository language rule).
import type { AddressDto, GroupNode_Serialize, PersonDto } from "../../src/lib/bindings";
import { BIN_GROUP_ID, makeEntry, PERSONAL_GROUP_ID, WORK_GROUP_ID, BANKING_GROUP_ID, type EntrySpec, type FixtureEntry } from "../../src/test/fixtures";

/** The lab's frozen "now" (capture.mjs sets the page clock to the same moment). */
export const NOW = Date.UTC(2026, 5, 15, 8, 24, 0);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ago = (days: number, hours = 0) => NOW - days * DAY - hours * HOUR;

const FAMILY = "group-family";
const TRAVEL = "group-travel";
const SERVERS = "group-servers";
const CLIENTS = "group-clients";

export function seedGroups(): GroupNode_Serialize[] {
  const group = (id: string, name: string, emoji: string | null, children: GroupNode_Serialize[] = []): GroupNode_Serialize => ({
    id, name, emoji, count: 0, isRecycleBin: id === BIN_GROUP_ID, children,
  });
  return [
    group(PERSONAL_GROUP_ID, "Personal", null, [
      group(BANKING_GROUP_ID, "Banking", "\u{1F3E6}"),
      group(FAMILY, "Family", "\u{1F46A}"),
      group(TRAVEL, "Travel", "\u{2708}\u{FE0F}"),
    ]),
    group(WORK_GROUP_ID, "Work", "\u{1F4BC}", [
      group(SERVERS, "Servers and infrastructure", "\u{1F5A5}\u{FE0F}", [group(CLIENTS, "Client projects", null)]),
    ]),
    group(BIN_GROUP_ID, "Bin", null),
  ];
}

const address = (a: Partial<AddressDto>): AddressDto => ({
  label: "", fullName: "", givenName: "", familyName: "", organization: "", addressLine1: "", addressLine2: "",
  city: "", region: "", postalCode: "", countryCode: "", countryName: "", phone: "", email: "", ...a,
});
const person = (p: Partial<PersonDto>): PersonDto => ({
  label: "", givenName: "", familyName: "", middleName: "", email: "", birthDate: "", addressIds: [], ...p,
});

const RUNBOOK = `# Home network

The router is in the hallway cupboard. **Reboot order matters**: modem first, then the router.

- Admin page: http://192.168.1.1
- Guest network: \`Maple-Guest\`
- Printer has a fixed address, *192.168.1.40*

## If the internet is down

1. Check the lights on the modem
2. Wait two minutes
3. Call the provider, customer number 4471-0098
`;

const SPECS: EntrySpec[] = [
  {
    id: "l-github", title: "GitHub", subtitle: "nora.lindqvist", favorite: true, hasTotp: true, hasPasskey: true,
    password: "vK7#mQ2x!tRw9ZpLd4Yc", urls: ["https://github.com/login", "https://gist.github.com"], groupId: WORK_GROUP_ID,
    notes: "Recovery codes are printed and kept in the blue folder.",
    passkey: { relyingParty: "github.com", username: "nora.lindqvist", created: ago(120), usable: true },
    customFields: [
      { key: "Recovery email", value: "nora@lindqvist.example", protected: false },
      { key: "Personal access token", value: "ghp_example_not_a_real_token", protected: true },
    ],
    signIn: { provider: "passkey", lastUsed: ago(0, 2) },
    history: [
      { modified: ago(400), password: "old-password-1", changedFields: ["Password"] },
      { modified: ago(210), username: "nlindqvist", changedFields: ["UserName", "URL"] },
      { modified: ago(60), password: "old-password-2", changedFields: ["Password", "Notes"] },
    ],
    modified: ago(12), created: ago(900), accessed: ago(0, 2), usageCount: 214,
  },
  { id: "l-google", title: "Google", subtitle: "nora.lindqvist@mail.example", favorite: true, hasTotp: true, password: "aB3$kd93jXpQ!v2m", urls: ["https://accounts.google.com"], signIn: { provider: "password", lastUsed: ago(1) }, modified: ago(3), usageCount: 180 },
  { id: "l-apple", title: "Apple Account", subtitle: "nora@lindqvist.example", hasPasskey: true, password: "Harbor-Violet-93-Kite", urls: ["https://account.apple.com"], modified: ago(33), usageCount: 40 },
  { id: "l-amazon", title: "Amazon", subtitle: "nora@lindqvist.example", password: "summer2019", urls: ["https://www.amazon.com"], flags: ["weak", "reused"], modified: ago(700), usageCount: 61 },
  { id: "l-netflix", title: "Netflix", subtitle: "family@lindqvist.example", groupId: FAMILY, password: "summer2019", urls: ["https://www.netflix.com"], flags: ["reused"], modified: ago(640), usageCount: 9 },
  { id: "l-spotify", title: "Spotify", subtitle: "nora.lindqvist", password: "f9!Lm2#qZx", urls: ["https://accounts.spotify.com"], signIn: { provider: "facebook", lastUsed: ago(9) }, modified: ago(48), usageCount: 12 },
  { id: "l-dropbox", title: "Dropbox", subtitle: "nora@lindqvist.example", password: "summer2019", urls: ["https://www.dropbox.com"], flags: ["reused"], modified: ago(420) },
  { id: "l-figma", title: "Figma", subtitle: "nora@studio-maple.example", groupId: WORK_GROUP_ID, urls: ["https://www.figma.com"], signIn: { provider: "google", lastUsed: ago(0, 5) }, modified: ago(20), usageCount: 88 },
  { id: "l-slack", title: "Slack", subtitle: "nora@studio-maple.example", groupId: WORK_GROUP_ID, urls: ["https://studio-maple.slack.com"], signIn: { provider: "google", lastUsed: ago(2) }, modified: ago(21), usageCount: 74 },
  { id: "l-linkedin", title: "LinkedIn", subtitle: "nora.lindqvist@mail.example", password: "Tr0ub4dor&3", urls: ["https://www.linkedin.com"], hasPasskey: true, modified: ago(95) },
  { id: "l-bank", title: "Nordbank", subtitle: "88231194", groupId: BANKING_GROUP_ID, favorite: true, hasTotp: true, password: "Quartz!Meadow!51", urls: ["https://online.nordbank.example"], notes: "Security question: first pet.", modified: ago(8), usageCount: 35 },
  { id: "l-broker", title: "Fjord Invest", subtitle: "nlindqvist", groupId: BANKING_GROUP_ID, hasTotp: true, password: "Quartz!Meadow!52", urls: ["https://fjordinvest.example"], modified: ago(77) },
  { id: "l-tax", title: "\u{414}\u{456}\u{44F} \u{2014} \u{434}\u{435}\u{440}\u{436}\u{430}\u{432}\u{43D}\u{456} \u{43F}\u{43E}\u{441}\u{43B}\u{443}\u{433}\u{438}", subtitle: "nora@lindqvist.example", password: "Kf83-hdYw-2lsP", urls: ["https://portal.example.ua"], modified: ago(150) },
  { id: "l-pharmacy", title: "\u{410}\u{43F}\u{442}\u{435}\u{43A}\u{430} \u{41F}\u{43E}\u{434}\u{43E}\u{440}\u{43E}\u{436}\u{43D}\u{438}\u{43A}", subtitle: "+380 50 000 00 00", password: "apteka1", urls: ["http://apteka.example.ua"], flags: ["weak", "insecureUrl"], modified: ago(505) },
  { id: "l-long", title: "Municipal Library of Greater Stockholm, reading room reservations and inter-library loans portal", subtitle: "nora.lindqvist+library-reservations-2024@subdomain.mail.example", password: "Lx92!mdPq#", urls: ["https://reservations.library.stockholm.example/account/login?return=/reading-room"], modified: ago(260) },
  { id: "l-empty", title: "Thermostat", subtitle: "", password: "", urls: [], flags: ["emptyPassword"], modified: ago(810) },
  { id: "l-airline", title: "SkyNorth Airlines", subtitle: "SN 4410 9921", groupId: TRAVEL, password: "Runway-Copper-17", urls: ["https://www.skynorth.example"], modified: ago(62) },
  { id: "l-booking", title: "Booking", subtitle: "nora@lindqvist.example", groupId: TRAVEL, password: "8sKd!wP0xz", urls: ["https://www.booking.com"], modified: ago(63) },
  { id: "l-aws", title: "AWS (production)", subtitle: "nora.admin", groupId: SERVERS, hasTotp: true, password: "Gd7$hs8Hw!lqP3nZ", urls: ["https://console.aws.amazon.com"], modified: ago(5), usageCount: 120 },
  { id: "l-grafana", title: "Grafana", subtitle: "nora@studio-maple.example", groupId: SERVERS, password: "s8!kdLw92nZ", urls: ["https://grafana.studio-maple.example"], signIn: { provider: "github", lastUsed: ago(4) }, modified: ago(14), usageCount: 51 },
  // One account saved twice: the older copy has another password, a note and a field of its own.
  { id: "l-shop1", title: "Oak & Pine Store", subtitle: "nora@lindqvist.example", password: "PineCone!22", urls: ["https://shop.oakpine.example"], hasTotp: true, modified: ago(33) },
  { id: "l-shop2", title: "oakpine.example", subtitle: "nora@lindqvist.example", groupId: FAMILY, password: "pinecone22", urls: ["https://shop.oakpine.example", "https://oakpine.example/account"], notes: "Loyalty number is on the back of the paper card.", customFields: [{ key: "Loyalty number", value: "3301-774", protected: false }, { key: "Gift card PIN", value: "4471", protected: true }], modified: ago(320) },
  { id: "l-post1", title: "Nordpost", subtitle: "nora@lindqvist.example", password: "Parcel-Lantern-60", urls: ["https://my.nordpost.example"], flags: ["reused"], modified: ago(15) },
  { id: "l-post2", title: "Nordpost (imported)", subtitle: "nora@lindqvist.example", password: "Parcel-Lantern-60", urls: ["https://my.nordpost.example"], flags: ["reused"], modified: ago(500) },
  { id: "l-client", title: "Larkspur CMS", subtitle: "studio-maple", groupId: CLIENTS, password: "Larks-88-pur!", urls: ["https://cms.larkspur.example"], modified: ago(17) },
  { id: "l-reddit", title: "Reddit", subtitle: "maple_and_ink", password: "x92Kd!sla", urls: ["https://www.reddit.com"], modified: ago(210) },

  { id: "c-visa", title: "Nordbank Visa", subtitle: "Nora Lindqvist", entryType: "card", groupId: BANKING_GROUP_ID, favorite: true, card: { holder: "Nora Lindqvist", number: "4242424242424242", expiry: "09/28", cvv: "314" }, notes: "Limit 3,000 a month.", modified: ago(41), usageCount: 23 },
  { id: "c-mc", title: "Studio Maple Mastercard", subtitle: "Studio Maple AB", entryType: "card", groupId: WORK_GROUP_ID, card: { holder: "Studio Maple AB", number: "5555555555554444", expiry: "02/27", cvv: "" }, modified: ago(99) },
  { id: "c-amex", title: "Amex Travel", subtitle: "Nora Lindqvist", entryType: "card", groupId: TRAVEL, card: { holder: "Nora Lindqvist", number: "378282246310005", expiry: "05/26", cvv: "1234" }, modified: ago(300) },

  {
    id: "p-nora", title: "Nora Lindqvist", subtitle: "nora@lindqvist.example", entryType: "person", favorite: true,
    person: person({ label: "Me", givenName: "Nora", middleName: "Elin", familyName: "Lindqvist", email: "nora@lindqvist.example", birthDate: "1988-04-23", addressIds: ["a-home", "a-office"] }),
    customFields: [{ key: "Passport number", value: "X00000000", protected: true }], modified: ago(30),
  },
  { id: "p-emil", title: "Emil Lindqvist", subtitle: "emil@lindqvist.example", entryType: "person", groupId: FAMILY, person: person({ givenName: "Emil", familyName: "Lindqvist", email: "emil@lindqvist.example", birthDate: "2015-11-02", addressIds: ["a-home"] }), modified: ago(31) },
  { id: "p-olena", title: "\u{41E}\u{43B}\u{435}\u{43D}\u{430} \u{41A}\u{43E}\u{432}\u{430}\u{43B}\u{44C}", subtitle: "olena@koval.example", entryType: "person", groupId: FAMILY, person: person({ givenName: "\u{41E}\u{43B}\u{435}\u{43D}\u{430}", familyName: "\u{41A}\u{43E}\u{432}\u{430}\u{43B}\u{44C}", email: "olena@koval.example" }), modified: ago(130) },

  { id: "a-home", title: "Home", subtitle: "Nora Lindqvist \u{b7} Stockholm", entryType: "address", address: address({ label: "", fullName: "Nora Lindqvist", givenName: "Nora", familyName: "Lindqvist", addressLine1: "Lindgatan 14", addressLine2: "Apartment 3B", city: "Stockholm", region: "Stockholms l\u{e4}n", postalCode: "114 26", countryCode: "SE", countryName: "Sweden", phone: "+46 8 555 010 22", email: "nora@lindqvist.example" }), notes: "Door code is on the fridge.", modified: ago(55) },
  { id: "a-office", title: "Studio Maple office", subtitle: "Work \u{b7} Nora Lindqvist \u{b7} Uppsala", entryType: "address", groupId: WORK_GROUP_ID, address: address({ label: "Work", fullName: "Nora Lindqvist", organization: "Studio Maple AB", addressLine1: "Kungsgatan 2", city: "Uppsala", postalCode: "753 10", countryCode: "SE", countryName: "Sweden" }), modified: ago(56) },
  { id: "a-parents", title: "Parents", subtitle: "Kyiv", entryType: "address", groupId: FAMILY, address: address({ addressLine1: "12 Sadova Street", city: "Kyiv", postalCode: "01001", countryCode: "UA", countryName: "Ukraine" }), modified: ago(180) },

  { id: "n-network", title: "Home network", entryType: "notes", notes: RUNBOOK, modified: ago(7), usageCount: 6 },
  { id: "n-wifi", title: "Summer house Wi-Fi", entryType: "notes", groupId: FAMILY, notes: "Network: Skerry\nPassword: ask Emil", modified: ago(290) },
  { id: "n-license", title: "Software licences", entryType: "notes", groupId: WORK_GROUP_ID, notes: "Sketching app: 0000-1111-2222", modified: ago(400) },

  { id: "f-passport", title: "Passport scans", subtitle: "3 files", entryType: "files", groupId: TRAVEL, attachments: [{ name: "passport-nora-2031.pdf", size: 2_411_520 }, { name: "passport-emil-2029.pdf", size: 1_988_100 }, { name: "visa-stamp-page.jpg", size: 845_000 }], notes: "Copies only. The originals are in the safe.", modified: ago(88) },
  { id: "f-keys", title: "SSH keys backup", subtitle: "1 file", entryType: "files", groupId: SERVERS, attachments: [{ name: "id_ed25519.tar.gz.age", size: 4_096 }], modified: ago(230) },
  { id: "f-contract", title: "Lease agreement", subtitle: "2 files", entryType: "files", attachments: [{ name: "lease-2025-signed.pdf", size: 5_120_000 }, { name: "inventory.xlsx", size: 38_000 }], modified: ago(200) },

  { id: "b-forum", title: "Old photography forum", subtitle: "noralind", groupId: BIN_GROUP_ID, inRecycleBin: true, password: "forum1", urls: ["http://forum.example"], modified: ago(1200) },
  { id: "b-gym", title: "Gym membership", subtitle: "nora@lindqvist.example", groupId: BIN_GROUP_ID, inRecycleBin: true, password: "Gym!2020", urls: ["https://gym.example"], modified: ago(900) },
  { id: "b-card", title: "Expired Visa", subtitle: "Nora Lindqvist", entryType: "card", groupId: BIN_GROUP_ID, inRecycleBin: true, card: { holder: "Nora Lindqvist", number: "4000056655665556", expiry: "01/24", cvv: "" }, modified: ago(870) },
];

export const seedEntries = (): FixtureEntry[] => SPECS.map(makeEntry);

export const groupNames: Record<string, string> = {
  [PERSONAL_GROUP_ID]: "Personal", [BANKING_GROUP_ID]: "Banking", [FAMILY]: "Family", [TRAVEL]: "Travel",
  [WORK_GROUP_ID]: "Work", [SERVERS]: "Servers and infrastructure", [CLIENTS]: "Client projects", [BIN_GROUP_ID]: "Bin",
};
