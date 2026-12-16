// Checks our Twilio signature code against the example in Twilio's docs.
import assert from "node:assert";
import { validTwilioSignature } from "../src/sig.js";
const params = { CallSid: "CA1234567890ABCDE", Caller: "+12349013030", Digits: "1234", From: "+12349013030", To: "+18005551212" };
const url = "https://mycompany.com/myapp.php?foo=1&bar=2";
assert.equal(await validTwilioSignature("12345", url, params, "0/KCTR6DLpKmkAf8muzZqo1nDgQ="), true);
assert.equal(await validTwilioSignature("12345", url, params, "0/KCTR6DLpKmkAf8muzZqo1nDgQ"), false);
assert.equal(await validTwilioSignature("12345", url, { ...params, Digits: "9" }, "0/KCTR6DLpKmkAf8muzZqo1nDgQ="), false);
console.log("signature ok");
