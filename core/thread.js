/** Petites lectures sur un fil de conversation, partagees par tous les appelants. */

/**
 * Nombre de messages client consecutifs a la fin du fil.
 *
 * C'est la mesure de « relance sans reponse » : trois messages d'affilee sans
 * qu'on ait repondu, c'est un client qui s'impatiente, et le garde-fou
 * `repeated_customer_messages` renvoie la conversation vers un humain.
 *
 * @param {{author: string}[]} messages
 * @returns {number} au moins 1
 */
export function countTrailingCustomerMessages(messages = []) {
  let count = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].author !== 'customer') break;
    count += 1;
  }
  return Math.max(1, count);
}

/**
 * Dernier message ecrit par le client, ou chaine vide.
 * @param {{author: string, text: string}[]} messages
 */
export function lastCustomerMessage(messages = []) {
  return [...messages].reverse().find((m) => m.author === 'customer')?.text ?? '';
}
