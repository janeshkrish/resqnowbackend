// Takes names, numbers and places out of what a customer said, before anything is saved for learning.
// It would rather take out too much than too little: a lost word costs one example, a kept phone number does not
// belong here at all.

const DIGIT_WORDS = "zero|oh|one|two|three|four|five|six|seven|eight|nine|double|triple|poojyam|onnu|rendu|moonu|naalu|anju|aaru|ezhu|ettu|ombadhu|பூஜ்யம்|ஒன்னு|ஒன்று|ரெண்டு|இரண்டு|மூணு|மூன்று|நாலு|நான்கு|அஞ்சு|ஐந்து|ஆறு|ஏழு|எட்டு|ஒன்பது|ஒம்பது";
const WORD = String.raw`[\p{L}\p{M}\p{N}'’.-]+`;
const START = String.raw`(?<![\p{L}\p{M}\p{N}])`;
const END = String.raw`(?![\p{L}\p{M}\p{N}])`;
/** Words that say what is wrong, which vehicle or what to do: never part of a place's name. */
const KNOWN = /^(?:en|ennoda|enoda|my|the|a|an|is|it|and|naan|naa|i|car|bike|scooty|scooter|auto|lorry|truck|van|tempo|bus|vandi|vehicle|ev|tyre|tire|puncture|punctured|flat|battery|petrol|diesel|engine|key|keys|saavi|charge|tow|towing|accident|breakdown|brake|clutch|chain|start|illa|illai|aagala|aayi\p{L}*|aagi\p{L}*|theern\p{L}*|nikk\p{L}*|nind\p{L}*|nin\p{L}*|maatti\p{L}*|venum|dead|stopped|stuck|lost|broke|broken|need|help|on|at|bunk|bus|stand|stop|கார்|பைக்|வண்டி|பஞ்சர்|டயர்|பேட்டரி|பெட்ரோல்|டீசல்|ஆயி\S*|ஆகி\S*|இல்ல\S*|நிக்\S*|நின்\S*|என்|என்னோட)$/iu;

const RULES = [
  [/\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/g, "[email]"],
  [/\b(?:https?:\/\/|www\.)\S+/gi, "[link]"],
  // TN 37 AB 1234, said or typed with any spacing.
  [/\b[a-z]{2}[\s-]?\d{1,2}[\s-]?[a-z]{1,3}[\s-]?\d{3,4}\b/gi, "[plate]"],
  // Four digits or more, however they are spaced: phone, OTP, pincode, Aadhaar, door number.
  [/(?:\+?\d[\s().-]{0,2}){4,}/g, "[number] "],
  [new RegExp(`${START}(?:(?:${DIGIT_WORDS}|\\d)(?:[\\s,-]+|$)){4,}`, "giu"), "[number] "],
  [new RegExp(`${START}(my name is|this is|i am called|en (?:per|peru|peyar)|enoda (?:per|peru)|ennoda (?:per|peru)|என் (?:பேர்|பெயர்)|என்னோட (?:பேர்|பெயர்))\\s+${WORD}(?:\\s+(?!and${END}|my${END}|en${END})\\p{Lu}[\\p{L}.]*)?`, "giu"), "$1 [name]"],
  [new RegExp(`${START}(near|next to|opposite|opp|behind|in front of|beside|close to|towards|from|going to)\\s+(?!\\[)(?:(?:the|a|an|my)\\s+)?${WORD}(?:\\s+(?!(?:and|but|my|the|with|car|bike|is|has|please|need|for)${END})${WORD}){0,3}`, "giu"), "$1 [place]"],
];
const AFTER_PLACE = new RegExp(`^(?:kitta|kitte|pakkathula|pakkathila|pakkam|arugil|edhirla|edhirula|pinnaadi|கிட்ட|பக்கத்துல|பக்கத்தில்|அருகில்|எதிர்ல|எதிரில்)$`, "iu");

/** "Gandhipuram bus stand kitta": in Tamil the place comes before the word for "near". */
function placesBefore(text) {
  const words = text.split(" ");
  for (let i = words.length - 1; i > 0; i--) {
    if (!AFTER_PLACE.test(words[i].replace(/[.,!?]+$/, ""))) continue;
    let from = i;
    const plain = (word) => word.replace(/[.,!?]+$/, "");
    // "bus stand" and "bunk" belong to the place; go past them, then take the name itself.
    while (from > 0 && /^(?:bus|stand|stop|bunk|petrol)$/i.test(plain(words[from - 1])) && i - from < 3) from--;
    while (from > 0 && i - from < 5 && !words[from - 1].startsWith("[") && !KNOWN.test(plain(words[from - 1]))) from--;
    if (from < i) { words.splice(from, i - from, "[place]"); i = from; }
  }
  return words.join(" ");
}

/** The sentence without names, numbers and places. `names`: the customer's own name, from their account. */
export function scrubSpeech(value, { names = [], max = 300 } = {}) {
  let text = String(value ?? "").normalize("NFC").replace(/\s+/g, " ").trim().slice(0, 600);
  for (const [re, to] of RULES) text = text.replace(re, to);
  text = placesBefore(text.replace(/\s+/g, " ").trim());
  const own = names.flatMap((name) => String(name ?? "").split(/[\s.]+/)).filter((part) => part.length >= 3).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (own.length) text = text.replace(new RegExp(`${START}(?:${own.join("|")})${END}`, "giu"), "[name]");
  return text.replace(/\s+/g, " ").trim().slice(0, max);
}
