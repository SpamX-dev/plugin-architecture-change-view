export function places(n: number) {
  const ending = new Intl.PluralRules("ru").select(n);
  return n + " " + (ending === "one" ? "место" : ending === "few" ? "места" : "мест");
}
