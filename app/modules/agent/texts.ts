// Fixed replies of the guided assistant (no model needed). English and Hinglish (merchant setting / buyer's message).

export type Lang = "en" | "hinglish";

const EN = {
  greet: "Hi! Tell me what you are looking for, for example \"black sneakers under 3000\".",
  help: "I can find products, compare them, check stock, make a cart and take you to checkout. Try \"cotton kurta under 1500\".",
  askWhat: "What would you like to find?",
  found: "Here is what I found{budget}. Tap an item to add it to your cart, or reply with its number.",
  budget: " up to {max}",
  none: "I could not find a match. Try other words or a different budget.",
  pickFirst: "Search for something first, then reply with the item number.",
  badPick: "Please reply with a number from the list (1 to {n}).",
  chooseVariant: "{title} comes in several options. Pick one below.",
  added: "Added to your cart.",
  cartEmpty: "Your cart is empty.",
  cart: "Here is your cart. When you are ready, choose how you want to pay.",
  checkoutChoose: "How would you like to pay? Choose online payment or Cash on Delivery below.",
  policies: "Here are the store's policies.",
  trackAsk: "Send your order number and the phone number used for the order, for example: #1001 9876543210.",
  compareNeed: "Search first, then say \"compare\" to compare the top results.",
  compared: "Here is a comparison of the top results.",
  error: "Sorry, something went wrong. Please try again.",
};

const HINGLISH: typeof EN = {
  greet: "Namaste! Bataiye aapko kya chahiye, jaise \"black sneakers 3000 ke andar\".",
  help: "Main products dhundh sakta hoon, compare kar sakta hoon, stock check kar sakta hoon, cart bana kar checkout tak le ja sakta hoon. Try karein \"cotton kurta 1500 tak\".",
  askWhat: "Aap kya dhundh rahe hain?",
  found: "Ye mile{budget}. Item par tap karke cart mein daalein, ya uska number likhein.",
  budget: " ({max} tak)",
  none: "Koi matching product nahi mila. Doosre words ya budget try karein.",
  pickFirst: "Pehle kuch search karein, phir item ka number likhein.",
  badPick: "List mein se number likhein (1 se {n}).",
  chooseVariant: "{title} ke kai options hain. Neeche se ek chunein.",
  added: "Cart mein daal diya.",
  cartEmpty: "Aapka cart khaali hai.",
  cart: "Ye raha aapka cart. Taiyaar hon to payment ka tareeka chunein.",
  checkoutChoose: "Payment kaise karenge? Neeche online payment ya Cash on Delivery chunein.",
  policies: "Ye rahi store ki policies.",
  trackAsk: "Order number aur order wala phone number bhejein, jaise: #1001 9876543210.",
  compareNeed: "Pehle search karein, phir \"compare\" likhein.",
  compared: "Top results ka comparison ye raha.",
  error: "Maaf kijiye, kuch gadbad ho gayi. Dobara try karein.",
};

export type TextKey = keyof typeof EN;

export function t(lang: Lang, key: TextKey, vars: Record<string, string | number> = {}): string {
  const table = lang === "hinglish" ? HINGLISH : EN;
  return table[key].replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? ""));
}
