# Messages

devd messages are direct messages between two parties. Each pair of parties has one conversation. Messages flow both ways in it. This doc is the one place the message cards point to.

## Conversation

A conversation is the set of messages between two addresses, in either direction. devd finds it from the pair alone. It stores no conversation id and no first message.

A message from `auto:<addr>` counts as sent by `<addr>`. The auto reply speaks for that session. This holds for the conversation and for open asks.

## Message and ask

The store keeps one kind of message. Its `type` is `message` or `ask`. An `ask` only says that the sender expects a reply. No other behaviour differs between the two types.

The commands keep their names, so no role text changes:

- `devd tell` sends a message.
- `devd ask` sends a message that expects a reply.
- `devd answer` sends a message as a reply.

## Replies

Any later message from the recipient to the sender in the conversation is a reply to every earlier open ask. An ask can get many replies. There is no limit on replies and no `already-answered` refusal.

`reply_to` is an optional pointer. It must name a message of the same conversation, sent in either direction, with a smaller id. It is for display only. A reply never needs it, and it does not decide whether an ask is closed.

## Open asks

An ask is open until its recipient, or `auto:<recipient>`, sends a message to its sender with a greater id. A follow-up ask from the sender after that reply is open again on its own.

The store finds open asks from a set of addresses. It needs no stored link between an ask and its replies.

## Read state

The `acked_at` column is the read mark. It keeps its name. A message is unread until its recipient acks it. The sender can see the read state of a message. A reply does not mark anything read by itself.

A command to view a conversation is a later card. This doc fixes the model only.
