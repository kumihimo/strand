---
name: writing
description: Use when writing prose that other people read in a repo that uses the strand plugin - design docs, RFCs, ADRs, READMEs, specs, commit messages, PR titles and descriptions, code comments and bead text. Keeps it plain and factual.
---

# Plain writing

Write the way an experienced engineer explains something in a code review: direct, specific and a little conversational. The reader wants the fact, the reason and where to find it.

## What each claim carries

- **Claim, then reason, then limit.** A decision comes with its reason, and the reason with where it stops holding. "The cache is per process, as the data changes once a day. A second instance would need its own invalidation."
- **Name the compromise.** When a choice gave something up, say what, in one sentence, and which way it went.
- **Locate the code.** A claim about behaviour names the file (and the function where it helps) that implements it.
- **Tie a principle to a place.** Name SOLID, separation of concerns or any other principle only where you can point at the code that follows it. A principle on its own says nothing.
- **Back a judgement or drop it.** "The parser is fast" needs a number or a comparison. Without one, cut it.

## Plain, not polished

Explain the mechanism itself. Do not explain by analogy ("think of it as", "a bit like") and do not use a figure of speech to make a point land. If a sentence has a metaphor in it, the fact is usually missing; write the fact instead.

These constructions read as writing rather than explaining. None is banned, but each has to carry a fact, not a rhythm:

| Watch for | Why | Instead |
| --- | --- | --- |
| `none of X, none of Y` | a rhetorical parallel | say it once |
| `not X but Y`, `X rather than Y` | tiring when it is in every paragraph | say what it is; name the alternative only when the alternative is the point |
| `whether X or Y` | balances a sentence that did not need it | pick the case that matters |
| three short sentences in a row | a cadence that draws attention to itself | one sentence, or two |
| `which is what makes/keeps/lets ...` | a formula that spreads | say what it does |
| a colon before the payoff | builds to a reveal | full stop, then the next sentence |

If a sentence says the same thing with the construction taken out, take it out.

**Read it aloud.** If it sounds like someone explaining the code to you at your desk, it is right. If it sounds like a sentence someone crafted, cut it down.

## Shape

- One main clause plus one qualifier per sentence. A sentence that needs two qualifiers is two sentences.
- A paragraph opens with its subject. A code comment opens with a verb ("Checks", "Returns", "Skips") and stays short; a long explanation is several short lines.
- Use a colon to introduce a list.
- Commit messages and PR descriptions say what changed, why, and any important decision, and stop.
