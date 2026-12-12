// Server-side refusal of the most commonly used passwords for public registration and recovery.
//
// The length policy (12+) already removes every short entry of the classic "top 10k" lists, so what matters here are the long
// forms people actually pick to satisfy a length rule: well-known phrases, keyboard walks, repeated characters and
// "common word + common suffix" combinations. The list is built once, lazily, from the tables below (about 10k entries of 12+
// characters), and compared lower-cased and NFKC-normalised, so `Password1234!` and `PASSWORD1234!` are both refused.
// It is a bundled static list: no network, no external service.

import { PasswordPolicyError, assertPasswordPolicy } from "../password.js";

const PHRASES = [
  "correcthorsebatterystaple", "iloveyouiloveyou", "passwordpassword", "letmeinletmein", "welcomewelcome", "trustno1trustno1",
  "qwertyuiop", "qwertyuiopasdf", "qwertyuiopasdfghjkl", "asdfghjklzxcv", "asdfghjklzxcvbnm", "zxcvbnmasdfgh", "1qaz2wsx3edc",
  "1qaz2wsx3edc4rfv", "1q2w3e4r5t6y", "1q2w3e4r5t6y7u", "qazwsxedcrfv", "qazwsxedcrfvtgb", "q1w2e3r4t5y6", "qwerty123456",
  "qwertyuiop123", "qwerty1234567", "abcdefghijkl", "abcdefghijklmnop", "abcdefghijklmnopqrstuvwxyz", "abcd1234abcd", "abc123abc123",
  "iloveyou1234", "iloveyou12345", "ilovemyfamily", "ilovemyself1", "ilovecats1234", "ilovedogs1234", "ihatemyjob123", "letmein123456",
  "welcome12345", "welcome123456", "welcome1234567", "administrator", "administrator1", "administrator123", "administrator1234",
  "changemechangeme", "changeme1234", "changeme12345", "changeme123456", "defaultpassword", "defaultpassword1", "yourpassword", "yourpassword1",
  "mypassword123", "mypassword1234", "mypassword12345", "mypassword1!", "thepassword123", "newpassword123", "newpassword1234", "newpassword12345",
  "password1234", "password12345", "password123456", "password1234567", "password12345678", "password123!@#", "password1234!", "password123!",
  "password1!@#$", "p@ssw0rd1234", "p@ssw0rd12345", "p@ssword1234", "p@ssword12345", "p@ssw0rd!@#$", "passw0rd1234", "passw0rd12345",
  "passw0rd123456", "passw0rdpassw0rd", "secretpassword", "secretpassword1", "supersecret123", "supersecretpassword", "topsecret1234",
  "monkeymonkey", "dragondragon", "football1234", "baseball1234", "basketball123", "superman1234", "batman123456", "spiderman1234",
  "starwars1234", "starwars12345", "pokemon12345", "minecraft123", "minecraft1234", "fortnite1234", "playstation1", "playstation123",
  "mercedes1234", "liverpool1234", "manchester1234", "chelsea12345", "barcelona1234", "realmadrid123", "juventus1234", "ferrari12345",
  "michaeljordan", "michaeljackson", "jordan232323", "harleydavidson", "freedom12345", "freedom123456", "sunshine1234", "sunshine12345",
  "princess1234", "princess12345", "princess123456", "butterfly1234", "butterfly123", "iloveyou2000", "trustnoone123", "trustnoone1234",
  "whatever1234", "whatever12345", "internet1234", "computer1234", "computer12345", "unlistd12345", "unlisted12345", "unlistd123456",
  "000000000000", "111111111111", "222222222222", "333333333333", "444444444444", "555555555555", "666666666666", "777777777777",
  "888888888888", "999999999999", "123456789012", "123456789123", "1234567890123", "12345678901234", "123456789012345", "1234567890123456",
  "098765432109", "0987654321098", "987654321098", "9876543210987", "012345678901", "123123123123", "321321321321", "456456456456",
  "147258369147", "147258369258", "159753159753", "159357159357", "741852963741", "789456123789", "135792468013", "246813579246",
  "112233445566", "11223344556677", "665544332211", "121212121212", "131313131313", "696969696969", "420420420420", "101010101010",
  "aaaaaaaaaaaa", "bbbbbbbbbbbb", "abababababab", "abcabcabcabc", "abcdabcdabcd", "qwqwqwqwqwqw", "asasasasasas", "zxzxzxzxzxzx",
  "aaaaaaaaaaaaaaaa", "aaaaaaaaaaaaaaaaaaaa", "qqqqqqqqqqqq", "wwwwwwwwwwww", "xxxxxxxxxxxx", "zzzzzzzzzzzz", "mmmmmmmmmmmm", "ssssssssssss",
  "thequickbrownfox", "thequickbrownfoxjumps", "thequickbrownfoxjumpsoverthelazydog", "lorem ipsum dolor", "hello world 123", "helloworld123", "helloworld1234",
  "helloworld12345", "hello12345678", "hellohello1234", "testtesttest", "testtest1234", "test12345678", "test123456789", "testpassword", "testpassword1",
  "testpassword123", "passwordtest", "passwordtest1", "usernamepassword", "emailpassword", "email1234567", "emailemail1234", "mailmail12345",
  "iamtheadmin", "iamtheadmin1", "iamtheadmin123", "loginlogin123", "login12345678", "registerregister", "recoverrecover1",
];

const BASES = [
  "password", "passw0rd", "p@ssword", "p@ssw0rd", "passwort", "motdepasse", "contrasena", "senha", "wachtwoord", "parola", "hasło", "salasana",
  "qwerty", "qwertyui", "qwertz", "azerty", "azertyuiop", "asdfgh", "asdfghjk", "zxcvbn", "zxcvbnm", "qazwsx", "qweasd", "qweasdzxc", "1qaz2wsx", "1q2w3e", "1q2w3e4r",
  "abc", "abcd", "abcde", "abcdef", "abcdefg", "abcdefgh", "letmein", "welcome", "login", "admin", "administrator", "root", "toor", "master", "manager", "superuser",
  "guest", "user", "username", "default", "changeme", "secret", "secure", "security", "private", "access", "trustno1", "whatever", "nothing", "anything", "something",
  "iloveyou", "ilovemyself", "ilovemom", "lovelove", "loveyou", "sweetheart", "babygirl", "babyboy", "princess", "angel", "angels", "angelina", "butterfly", "flower",
  "sunshine", "sunny", "rainbow", "starlight", "superstar", "supergirl", "superman", "batman", "spiderman", "ironman", "wolverine", "naruto", "pokemon", "pikachu",
  "starwars", "startrek", "harrypotter", "hogwarts", "gandalf", "matrix", "terminator", "avatar", "disney", "mickey", "minnie", "donald", "simpsons", "snoopy",
  "monkey", "dragon", "tiger", "lion", "eagle", "falcon", "shadow", "phoenix", "panther", "wolf", "cobra", "viper", "ninja", "samurai", "warrior", "hunter", "killer",
  "master", "wizard", "magic", "legend", "champion", "winner", "freedom", "liberty", "victory", "hero", "titan", "thunder", "lightning", "hurricane", "tornado",
  "football", "baseball", "basketball", "soccer", "hockey", "tennis", "golf", "boxing", "cricket", "rugby", "volleyball", "swimming", "running", "cycling",
  "liverpool", "arsenal", "chelsea", "manchester", "barcelona", "realmadrid", "juventus", "milan", "inter", "bayern", "ferrari", "mercedes", "porsche", "bmw",
  "audi", "toyota", "honda", "mustang", "corvette", "harley", "yamaha", "suzuki", "ducati", "lamborghini", "maverick", "jordan", "lakers", "yankees", "cowboys",
  "computer", "internet", "network", "server", "system", "windows", "linux", "ubuntu", "android", "iphone", "apple", "google", "facebook", "twitter", "youtube",
  "netflix", "amazon", "microsoft", "samsung", "nintendo", "playstation", "xbox", "minecraft", "fortnite", "roblox", "warcraft", "diablo", "counterstrike",
  "mypassword", "thepassword", "newpassword", "oldpassword", "mysecret", "mylove", "mylife", "myfamily", "myhome", "mydog", "mycat", "mybaby", "mymoney",
  "summer", "winter", "spring", "autumn", "january", "february", "march", "april", "june", "july", "august", "september", "october", "november", "december",
  "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday", "morning", "midnight", "tomorrow", "yesterday", "forever", "together", "always",
  "michael", "jennifer", "jessica", "ashley", "daniel", "matthew", "joshua", "andrew", "christopher", "nicholas", "anthony", "william", "jonathan", "samantha",
  "elizabeth", "charlotte", "alexander", "alexandra", "victoria", "stephanie", "benjamin", "jacqueline", "katherine", "nathaniel", "sebastian", "francesco",
  "giuseppe", "alessandro", "giovanni", "marco", "luca", "andrea", "matteo", "lorenzo", "davide", "simone", "federico", "roberto", "stefano", "paolo", "antonio",
  "juventus", "napoli", "roma", "lazio", "fiorentina", "torino", "ciaociao", "ciaobella", "ciaomamma", "mammamia", "forzaitalia", "italia", "milano", "firenze",
  "chocolate", "cookie", "cheese", "pizza", "banana", "cherry", "orange", "peanut", "coffee", "whiskey", "vodka", "tequila", "beer", "pepper", "ginger", "pumpkin",
  "hello", "helloworld", "hellokitty", "goodmorning", "goodluck", "thankyou", "welcomehome", "homesweethome", "business", "company", "office", "work", "money",
  "dollar", "million", "billion", "bitcoin", "ethereum", "crypto", "blockchain", "trading", "invest", "lottery", "jackpot", "casino", "poker", "blackjack",
  "test", "testing", "tester", "demo", "sample", "example", "temp", "temporary", "backup", "database", "mailbox", "email", "unlistd", "unlisted", "privatemail",
  "starfish", "dolphin", "elephant", "giraffe", "penguin", "kangaroo", "bulldog", "poodle", "labrador", "rottweiler", "mustang", "pegasus", "unicorn", "mermaid",
];

const SUFFIXES = [
  "", "1", "12", "123", "1234", "12345", "123456", "1234567", "12345678", "123456789", "0", "00", "000", "0000", "00000", "000000", "01", "007", "11", "111", "1111",
  "11111", "111111", "2", "22", "222", "2222", "22222", "3", "33", "333", "3333", "69", "666", "6969", "777", "7777", "888", "999", "9999", "99999", "789", "321", "4321",
  "54321", "654321", "987654321", "112233", "121212", "123123", "123321", "147258", "159753", "147852", "741852", "852456", "963852", "654123", "321654", "456789",
  "!", "!!", "!!!", "1!", "12!", "123!", "1234!", "12345!", "@", "@1", "@12", "@123", "@1234", "@12345", "#1", "#123", "$1", "$123", "*", "*1", "*123", "?", ".", "..", "...",
  "1.", "123.", "_1", "_12", "_123", "_1234", "-1", "-12", "-123", "-1234", ".1", ".12", ".123", ".1234", "!@#", "!@#$", "!@#$%", "!@#$%^", "@#$", "@#$%", "#$%",
  "2000", "2001", "2002", "2003", "2004", "2005", "2006", "2007", "2008", "2009", "2010", "2011", "2012", "2013", "2014", "2015", "2016", "2017", "2018", "2019", "2020",
  "2021", "2022", "2023", "2024", "2025", "2026", "2027", "1990", "1991", "1992", "1993", "1994", "1995", "1996", "1997", "1998", "1999", "1980", "1985", "1970", "1975",
  "2000!", "2010!", "2020!", "2021!", "2022!", "2023!", "2024!", "2025!", "2026!", "2024@", "2025@", "2026@", "!2024", "!2025", "!2026", "@2024", "@2025", "@2026",
  "abc", "abc123", "abcd", "abcd1234", "qwe", "qwe123", "qwerty", "asd", "asd123", "xyz", "xyz123", "pass", "pass123", "password", "password1", "password123", "admin",
  "admin123", "root", "user", "love", "me", "you", "forever", "baby", "boy", "girl", "man", "pro", "king", "queen", "boss", "cool", "best", "star", "team", "fan",
];

const PREFIXES = ["", "my", "the", "i", "ilove", "super", "mega", "big", "little", "new", "old", "our", "we", "x", "mr", "ms", "dr", "real"];

const PHRASE_SET: ReadonlySet<string> = new Set(PHRASES);
const BASE_SET: ReadonlySet<string> = new Set(BASES);
const SUFFIX_SET: ReadonlySet<string> = new Set(SUFFIXES);

const WALKS = [
  "qwertyuiopasdfghjklzxcvbnm",
  "1234567890123456789012345",
  "abcdefghijklmnopqrstuvwxyz",
  "1q2w3e4r5t6y7u8i9o0p",
  "1qaz2wsx3edc4rfv5tgb6yhn7ujm8ik9ol0p",
  "qazwsxedcrfvtgbyhnujmikolp",
].flatMap((w) => [w, [...w].reverse().join("")]);

/** base (repeated up to any times) followed by a common suffix */
function baseThenSuffix(rest: string): boolean {
  for (let i = 1; i <= rest.length; i++) {
    const base = rest.slice(0, i);
    if (!BASE_SET.has(base)) continue;
    let tail = rest.slice(i);
    if (SUFFIX_SET.has(tail)) return true;
    while (tail.startsWith(base)) {
      tail = tail.slice(base.length);
      if (SUFFIX_SET.has(tail)) return true;
    }
  }
  return false;
}

/**
 * True when the password (NFKC, lower-cased) is on the bundled common-password list: a known phrase, a keyboard or digit walk,
 * a short unit repeated, or [prefix] + common word (repeated) + common suffix (about 480 x 270 x 18 combinations, matched by
 * decomposition so nothing large is built in memory). Passwords over 64 characters are never matched.
 */
export function isCommonPassword(password: string): boolean {
  const p = password.normalize("NFKC").toLowerCase();
  if (p.length === 0 || p.length > 64) return false;
  if (PHRASE_SET.has(p)) return true;
  if (/^(.{1,4}?)\1+$/u.test(p)) return true; // aaaaaaaaaaaa, 123123123123, abababababab
  if (p.length >= 8 && WALKS.some((w) => w.includes(p))) return true;
  for (const prefix of PREFIXES) {
    if (p.startsWith(prefix) && baseThenSuffix(p.slice(prefix.length))) return true;
  }
  return false;
}

/** Length policy plus the common-password list. Throws PasswordPolicyError (the route maps it to 400 `weak_password`). */
export function assertPublicPasswordPolicy(password: string): void {
  assertPasswordPolicy(password);
  if (isCommonPassword(password)) throw new PasswordPolicyError("That password is too common. Choose a less predictable one.");
}
