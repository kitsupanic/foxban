import { newPasswordProblem } from "@foxban/shared";
import { describe, expect, it } from "vitest";

/** The shared new-password rule the signup and profile forms and the API all run. */
describe("newPasswordProblem", () => {
  it("refuses a common word, alone or with a short run of digits or symbols after it", () => {
    for (const common of [
      "Password1!",
      "Summer2024",
      "football1",
      "iloveyou1",
      "P@ssw0rd",
      "qwertyuiop",
      "Monkey123!",
      "letmein!",
    ]) {
      expect(newPasswordProblem(common), common).toBe("Choose a less predictable password.");
    }
  });

  it("accepts a passphrase, even one that contains a common word, and a word followed by a long random tail", () => {
    for (const strong of [
      "correct horse battery staple",
      "my summer by the lake",
      "password manager vault",
      "dragon-fruit-salad",
      "k9#m2$p1",
      "summer83920571",
    ]) {
      expect(newPasswordProblem(strong), strong).toBeNull();
    }
  });
});
