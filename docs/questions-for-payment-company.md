# Questions for the payment company

Take this list to each provider you speak to. The answers set real limits in the system, so please get them in writing where you can. Questions marked ★ can stop the whole model.

## 1. Are we allowed to do this?

1. ★ May a merchant hold customer payments in its balance for days or weeks before paying a third party, as an escrow service? Is there a maximum holding time?
2. ★ Do your terms or your licence require anything special for this use (a separate account, a contract clause, regulator notice)?
3. Can the funds be kept in an account separate from our own operating money?
4. Does the balance earn interest, and if so, whose is it?

## 2. Limits

5. ★ Largest single payment a customer can make, per method (telebirr, CBE Birr, M-PESA, bank transfer, cards).
6. Daily and monthly limits per customer and for us as merchant.
7. ★ Largest single payout (transfer) and daily payout limit.
8. How many API calls per second do you allow for collection, transfer and status checks?

## 3. Money timing

9. When does a customer payment become available in our balance: instantly, same day, next day?
10. ★ Do you ever sweep our balance to our bank account automatically? Can that be turned off?
11. How long does a payout take to reach a bank account, and a wallet?
12. Can a customer payment be reversed after it is confirmed (a chargeback or dispute at the wallet or bank)? Up to how long after?

## 4. Fees

13. Your charge per collection, per payout and per refund.
14. ★ On a refund, do you return your original charge? Do you charge again?
15. Is your charge taken from the amount received, or billed separately?

## 5. Payouts and refunds

16. Does a payout need a manual approval or one-time code on your side? Can it be fully automatic through the API?
17. Can we look up the name on a bank account or wallet before paying out?
18. Can a refund go back to the original payment method automatically? Partial refunds?
19. If we send the same payout request twice with the same reference, do you guarantee it is paid only once?

## 6. Technical

20. A test environment with test credentials, covering collection, payout and refund.
21. Signed notifications (webhooks): which events, how they are signed, and how you retry.
22. An API to check the status of a payment and a payout by our reference.
23. A daily report of every movement, by file or API, with your reference and ours.
24. Does the notification for a payment include the payer's name or phone number?
25. Your uptime commitment, maintenance windows and a contact for incidents.

## 7. Compliance

26. What customer checks do you need us to do, and what do you do yourselves?
27. What reports will you or the regulator expect from us?
28. Where are your servers, and where is transaction data stored?

## 8. Added 29 Nov 2026

29. If we send a refund or a transfer again with the same reference (because your answer to the first request was lost), do you treat it as the same refund or transfer, and never make it twice? Does your status call show a refund or transfer as soon as it has been accepted?
30. Once you have reported a refund or transfer as failed, can a new request with the same reference ever make a new one? Or does the same reference always return that failure?
31. If a request to make a transfer or refund reaches you late (for example two minutes after we sent it, because of a network fault), can you still make it? How long after we send a request can it still take effect?

## 9. Added 30 Nov 2026

32. When we open a payment with an expiry time, does your checkout (and any payment request already sent to the customer's phone) stop accepting payment at that time? If not, how long after it can the customer still pay? We keep watching a closed payment for three days after its expiry time, so this decides whether that is long enough.
33. How long after a customer's payment can we still refund it to the same account or wallet? A deal can stay open for weeks before it is cancelled. If a refund is refused because the payment is too old, what is the other way to return the money?

## 10. Added 1 Dec 2026

34. When you accept a transfer or refund we ask for, does the balance your balance endpoint reports go down at once, or only when the transfer completes? If a transfer fails, when does the money show in that balance again? We check every hour that this balance, with the transfers you have accepted and not finished, covers everything we owe customers.
