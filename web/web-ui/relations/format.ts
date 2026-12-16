export function places(n: number) {
  const ending = new Intl.PluralRules("ru").select(n);
  return n + " " + (ending === "one" ? "место" : ending === "few" ? "места" : "мест");
}

export function coverageText(model: { indexed: number; eligible: number }) {
  return "TypeScript / JavaScript · файлов в индексе: " + model.indexed + " из " + model.eligible +
    (model.indexed < model.eligible ? " · Частичное покрытие" : "");
}
