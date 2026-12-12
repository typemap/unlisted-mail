import type { Provider } from "./types";

/** Seed material for the in-memory mock. Everything here is fictional. */

export interface SeedAccount {
  key: string;
  email: string;
  displayName: string;
  provider: Provider;
  color: string;
}

export const SEED_ACCOUNTS: SeedAccount[] = [
  { key: "harbor", email: "alex@harborstudio.eu", displayName: "Alex Rivera", provider: "custom", color: "hsl(262 78% 78%)" },
  { key: "gmail", email: "alex.rivera.design@gmail.com", displayName: "Alex Rivera", provider: "gmail", color: "hsl(38 92% 68%)" },
  { key: "unlisted", email: "alex@unlistd.xyz", displayName: "Alex Rivera", provider: "unlisted", color: "hsl(158 62% 68%)" },
];

export type HtmlKind = "newsletter" | "receipt" | "digest" | "invite";

export interface SeedMessage {
  acc: "harbor" | "gmail" | "unlisted";
  role: "inbox" | "sent" | "drafts" | "archive" | "junk" | "trash" | "projects";
  /** Minutes before "now". */
  ago: number;
  from: [string | null, string];
  /** Defaults to the account itself. */
  to?: [string | null, string];
  subject: string;
  body: string;
  thread?: string;
  unread?: boolean;
  starred?: boolean;
  html?: HtmlKind;
  files?: [string, string, number][]; // filename, mime, size
}

const A = "alex@harborstudio.eu";
const G = "alex.rivera.design@gmail.com";
const U = "alex@unlistd.xyz";

export const SEED_MESSAGES: SeedMessage[] = [
  // ---- harbor (custom IMAP, work) ----
  { acc: "harbor", role: "inbox", ago: 6, from: ["Priya Nair", "priya@harborstudio.eu"], subject: "Brand refresh: round 2 files", thread: "brand", unread: true, starred: true,
    body: "Hi Alex,\n\nRound 2 is attached. The palette moved warmer after Tuesday's review and I tightened the wordmark spacing at small sizes. Could you check the 16px lockup before we send it on to the client?\n\nI'll be offline from 17:00 but Marcus has the source files.\n\nThanks,\nPriya",
    files: [["harbor-brand-round2.pdf", "application/pdf", 4_412_000], ["palette-v2.png", "image/png", 386_000]] },
  { acc: "harbor", role: "inbox", ago: 41, from: ["Marcus Lindqvist", "marcus@lindqvist-co.se"], subject: "Invoice 2291: payment terms", unread: true,
    body: "Hello Alex,\n\nPlease find the revised invoice attached. As discussed we moved to net 30 and added the second revision round as a separate line.\n\nLet me know if your finance team needs a PO reference on it.\n\nBest regards,\nMarcus",
    files: [["invoice-2291.pdf", "application/pdf", 98_400]] },
  { acc: "harbor", role: "inbox", ago: 95, from: ["Linear", "notifications@linear.example"], subject: "Weekly digest: 12 issues moved to Done", html: "digest", unread: true,
    body: "Your weekly Linear digest. 12 issues moved to Done, 4 new, 2 overdue. Open Linear for details." },
  { acc: "harbor", role: "inbox", ago: 160, from: ["Hana Okafor", "hana@harborstudio.eu"], subject: "Offsite: lakeside venue, Thursday 14th", thread: "offsite", unread: true,
    body: "Team,\n\nThe lakeside room is free on the 14th and they can do lunch for 14 people. Can everyone confirm by Wednesday noon? I need the final headcount for the booking.\n\nHana" },
  { acc: "harbor", role: "inbox", ago: 190, from: ["Tomas Berg", "tomas@harborstudio.eu"], subject: "Re: Offsite: lakeside venue, Thursday 14th", thread: "offsite",
    body: "In. Vegetarian for me please. Does the venue have a screen? I'd like to run the retro slides.\n\n> The lakeside room is free on the 14th..." },
  { acc: "harbor", role: "sent", ago: 205, from: ["Alex Rivera", A], to: ["Hana Okafor", "hana@harborstudio.eu"], subject: "Re: Offsite: lakeside venue, Thursday 14th", thread: "offsite",
    body: "Count me in, two nights if the rooms allow it.\n\nAlex" },
  { acc: "harbor", role: "inbox", ago: 300, from: ["Calendar", "calendar@harborstudio.eu"], subject: "Invitation: Design review, Tue 15:00 to 16:00", html: "invite",
    body: "Design review. Tue 15:00 to 16:00. Meeting room 2 / video link in the invite." },
  { acc: "harbor", role: "inbox", ago: 380, from: ["Figma", "no-reply@figma.example"], subject: "Elena commented in Harbor / Brand / Wordmark", 
    body: "Elena Marchetti commented on Wordmark:\n\n\"Can we try a heavier weight for the 'H'? It disappears at favicon size.\"\n\nOpen in Figma to reply." },
  { acc: "harbor", role: "inbox", ago: 640, from: ["Stripe", "receipts@stripe.example"], subject: "Your receipt from Harbor Studio [#1904-2205]", html: "receipt",
    body: "Receipt from Harbor Studio. Amount paid 1,240.00 EUR. Paid with Visa ending 4242." },
  { acc: "harbor", role: "inbox", ago: 900, from: ["GitHub", "notifications@github.example"], subject: "[harbor/site] PR #418: Fix hero image layout shift",
    body: "@tomasberg requested your review on #418.\n\nFixes the cumulative layout shift on the home hero by reserving the aspect ratio. Lighthouse CLS 0.21 to 0.01.\n\nView it on GitHub: https://github.example/harbor/site/pull/418" },
  { acc: "harbor", role: "inbox", ago: 1500, from: ["Priya Nair", "priya@harborstudio.eu"], subject: "Re: Brand refresh: round 2 files", thread: "brand",
    body: "Quick follow-up: the client wants a monochrome version too. I'll start on it tomorrow." },
  { acc: "harbor", role: "sent", ago: 1560, from: ["Alex Rivera", A], to: ["Priya Nair", "priya@harborstudio.eu"], subject: "Re: Brand refresh: round 2 files", thread: "brand",
    body: "Looks great. One note on the 16px lockup: the counter in the 'a' closes up. Can we open it by half a pixel?\n\nAlex" },
  { acc: "harbor", role: "inbox", ago: 2100, from: ["Elena Marchetti", "elena@harborstudio.eu"], subject: "Wordmark weights", starred: true,
    body: "Attached are three weights of the wordmark so you can compare. I'd go with the middle one.", files: [["wordmark-weights.fig", "application/octet-stream", 1_820_000]] },
  { acc: "harbor", role: "archive", ago: 4300, from: ["Marcus Lindqvist", "marcus@lindqvist-co.se"], subject: "Statement of work, signed", 
    body: "Signed copy attached for your records.", files: [["sow-signed.pdf", "application/pdf", 212_000]] },
  { acc: "harbor", role: "archive", ago: 5200, from: ["Hana Okafor", "hana@harborstudio.eu"], subject: "Q4 planning notes",
    body: "Notes from today:\n- Ship the new site by mid-Jan\n- Hire a motion designer\n- Move invoicing to the new system\n\nHana" },
  { acc: "harbor", role: "projects", ago: 3000, from: ["Tomas Berg", "tomas@harborstudio.eu"], subject: "Atlas rebrand: kickoff agenda",
    body: "Agenda for Thursday:\n1. Goals and constraints\n2. Audience interviews\n3. Timeline\n\nPlease add anything missing." },
  { acc: "harbor", role: "trash", ago: 7000, from: ["Printer Supplies Direct", "offers@printsupply.example"], subject: "Toner sale ends tonight",
    body: "Save 30% on all toner cartridges until midnight." },
  { acc: "harbor", role: "junk", ago: 1100, from: ["Lottery Desk", "winner@prize-claims.example"], subject: "You have been selected", 
    body: "Congratulations, you are our lucky winner. Reply with your bank details." },
  { acc: "harbor", role: "drafts", ago: 20, from: ["Alex Rivera", A], to: ["Marcus Lindqvist", "marcus@lindqvist-co.se"], subject: "Re: Invoice 2291: payment terms",
    body: "Hi Marcus,\n\nThanks for the revision. Net 30 is fine; I'll forward it to finance today." },

  // ---- gmail (personal) ----
  { acc: "gmail", role: "inbox", ago: 14, from: ["Mum", "marta.rivera@mailbox.example"], subject: "Sunday lunch?", unread: true, starred: true,
    body: "Hi love,\n\nAre you still coming on Sunday? Dad is making the lentil thing. Bring the photos from the trip if you have them printed.\n\nMum xx" },
  { acc: "gmail", role: "inbox", ago: 75, from: ["Northwind Air", "bookings@northwind-air.example"], subject: "Your trip to Lisbon: check-in opens soon", html: "receipt", unread: true,
    body: "Check-in opens 24 hours before departure. Booking reference NW7K2Q. Flight NW 482, 08:45 to 11:10." },
  { acc: "gmail", role: "inbox", ago: 220, from: ["Field Notes", "editor@fieldnotes.example"], subject: "The December issue: small software, long reading", html: "newsletter", unread: true,
    body: "Six essays on small software. Read online: https://fieldnotes.example/issue/12" },
  { acc: "gmail", role: "inbox", ago: 420, from: ["Meridian Bank", "alerts@meridianbank.example"], subject: "New sign-in to your account", 
    body: "We noticed a new sign-in from Windows in Lisbon, Portugal. If this was you, no action is needed.\n\nIf it was not you, secure your account from the app." },
  { acc: "gmail", role: "inbox", ago: 800, from: ["Jonas Weber", "jonas.weber@mailbox.example"], subject: "Climbing on Saturday", thread: "climb", unread: true,
    body: "Hall opens at 9. I booked two spots. Rope or boulder?" },
  { acc: "gmail", role: "sent", ago: 760, from: ["Alex Rivera", G], to: ["Jonas Weber", "jonas.weber@mailbox.example"], subject: "Re: Climbing on Saturday", thread: "climb",
    body: "Boulder, my shoulder needs the easier day. 9 works." },
  { acc: "gmail", role: "inbox", ago: 700, from: ["Jonas Weber", "jonas.weber@mailbox.example"], subject: "Re: Climbing on Saturday", thread: "climb",
    body: "Deal. I'll bring chalk." },
  { acc: "gmail", role: "inbox", ago: 1700, from: ["Stay & Co", "reservations@stayandco.example"], subject: "Booking confirmed: Alfama Loft, 3 nights", html: "receipt",
    body: "Your booking is confirmed. Check-in from 15:00. Total 412.00 EUR." },
  { acc: "gmail", role: "inbox", ago: 2600, from: ["Spotify", "no-reply@spotify.example"], subject: "Your receipt", html: "receipt", 
    body: "Thanks for your payment. Premium Individual, 10.99 EUR." },
  { acc: "gmail", role: "inbox", ago: 3200, from: ["Dr. Silva's Office", "reception@silva-dental.example"], subject: "Appointment reminder: Tue 9:30",
    body: "This is a reminder of your appointment on Tuesday at 9:30. Reply to reschedule." },
  { acc: "gmail", role: "inbox", ago: 4800, from: ["Elisa", "elisa.k@mailbox.example"], subject: "Photos from the weekend", unread: true,
    body: "Finally sorted them. Link expires in 30 days:\nhttps://photos.example/a/weekend", files: [["IMG_2041.jpg", "image/jpeg", 2_300_000], ["IMG_2044.jpg", "image/jpeg", 1_980_000], ["IMG_2051.jpg", "image/jpeg", 2_410_000]] },
  { acc: "gmail", role: "archive", ago: 9000, from: ["Meridian Bank", "statements@meridianbank.example"], subject: "Your November statement is ready",
    body: "Your statement is ready in the app.", files: [["statement-2026-11.pdf", "application/pdf", 142_000]] },
  { acc: "gmail", role: "archive", ago: 12000, from: ["Amazon-ish Shop", "orders@shopbox.example"], subject: "Delivered: Desk lamp", html: "receipt",
    body: "Your package was delivered. Rate your purchase." },
  { acc: "gmail", role: "junk", ago: 500, from: ["Crypto Gains", "ceo@fast-gains.example"], subject: "10x your savings this week",
    body: "Limited seats. Click now." },
  { acc: "gmail", role: "trash", ago: 6000, from: ["Shoe Outlet", "hello@shoeoutlet.example"], subject: "Last chance: free shipping",
    body: "Free shipping ends today.", html: "newsletter" },
  { acc: "gmail", role: "drafts", ago: 90, from: ["Alex Rivera", G], to: ["Elisa", "elisa.k@mailbox.example"], subject: "Re: Photos from the weekend",
    body: "These are great, the one at the pier especially. Can you send the originals?" },
  { acc: "gmail", role: "sent", ago: 1800, from: ["Alex Rivera", G], to: ["Mum", "marta.rivera@mailbox.example"], subject: "Flights are booked",
    body: "Landing at 11:10 on the 20th. Will take the metro, no need to pick me up.\n\nAlex" },

  // ---- unlisted ----
  { acc: "unlisted", role: "inbox", ago: 3, from: ["Ioan Petrescu", "ioan@unlistd.xyz"], subject: "Q3 roadmap review: notes and open questions", unread: true, thread: "roadmap",
    body: "Hi Alex,\n\nI went through the latest version and wrote down my notes. Three open questions:\n\n1. Do we ship the desktop client before or after the key-transparency work?\n2. Who owns the IMAP import story?\n3. Are we comfortable with Gmail app passwords as the phase-1 path?\n\nHappy to talk it through tomorrow.\n\nIoan" },
  { acc: "unlisted", role: "inbox", ago: 55, from: ["Lena Vogt", "lena@unlistd.xyz"], subject: "Re: Venue for the offsite", unread: true,
    body: "Lakeside works for me. Can someone confirm the headcount?" },
  { acc: "unlisted", role: "inbox", ago: 130, from: ["unlisted", "hello@unlistd.xyz"], subject: "Welcome to unlisted", html: "newsletter", unread: true,
    body: "Your mailbox is ready. You can reply to this message to say hello to the team." },
  { acc: "unlisted", role: "inbox", ago: 330, from: ["Security digest", "security@unlistd.xyz"], subject: "Your sign-in activity this week", html: "digest",
    body: "3 sign-ins from 2 devices. No blocked attempts." },
  { acc: "unlisted", role: "inbox", ago: 1200, from: ["Aiko Tanaka", "aiko@tanaka-legal.example"], subject: "Contract amendment v3 and the architecture diagram", starred: true,
    body: "Hi Alex,\n\nAttached are the amendment (PDF) and the diagram. Section 4.2 is the one to look at.\n\nAiko", files: [["amendment-v3.pdf", "application/pdf", 310_000], ["architecture.svg", "image/svg+xml", 54_000]] },
  { acc: "unlisted", role: "inbox", ago: 2000, from: ["Ioan Petrescu", "ioan@unlistd.xyz"], subject: "Re: Q3 roadmap review", thread: "roadmap",
    body: "Following up on this, we can fold the IMAP import into phase 2." },
  { acc: "unlisted", role: "inbox", ago: 2800, from: ["Priya Raman", "priya@keyvault.example"], subject: "Encrypted: keys for the shared vault",
    body: "-----BEGIN PGP MESSAGE-----\n\nhQEMA3o3Xk5nQ1m1AQf/...\n-----END PGP MESSAGE-----" },
  { acc: "unlisted", role: "sent", ago: 2500, from: ["Alex Rivera", U], to: ["Ioan Petrescu", "ioan@unlistd.xyz"], subject: "Re: Q3 roadmap review", thread: "roadmap",
    body: "Thanks Ioan. I think IMAP import in phase 2 is right; let's decide tomorrow." },
  { acc: "unlisted", role: "archive", ago: 7000, from: ["Field Notes", "editor@fieldnotes.example"], subject: "November issue", html: "newsletter",
    body: "Six essays about maps." },
  { acc: "unlisted", role: "trash", ago: 8000, from: ["Domain Registrar", "no-reply@registrar.example"], subject: "Renewal notice",
    body: "Your domain renews in 60 days." },
];
