# The agent pass proposes moves; the server checks them and the admin chooses

Issue #40 adds an optional agent pass that reworks a generator draft to honour more preferences, including preference notes written in plain language. We decided the agent never writes assignments. It proposes moves (reassign a seat, swap two assignments) through tools, and the server checks each move with the same hard rules and eligibility policy the generator uses (ADR 0001), handing any blocking reason back so the agent can try something else. Nothing is saved until the agent finishes and an admin chooses either the agent version or the generator draft as a whole. Only then is the schedule stored, settled (ADR 0004) and announced.

## Considered Options

- **Save the agent's result straight away**: simpler, but people would be notified and charged by a model's output no one had looked at.
- **Let the admin accept moves one at a time**: moves depend on each other (a swap chain breaks if half of it is taken), so a partial pick could leave coverage or settlement in a state neither side produced.
- **Whole version, chosen after a preview** (chosen).

## Consequences

- Compared with the generator draft, the agent version may not add an open shift, touch a contractor shift, put anyone on a must-off day (it may keep someone on an unaffordable must-off day where the draft did), break a shift maximum or the consecutive-night limit, raise anyone's uncovered shortfall, or raise the team's total vacation charges.
- Vacation charges, shortfall and extra days are worked out only for the version the admin saves, so no one sees numbers from a version that was thrown away.
- The agent is given the generator's own figures (claim strength, preference standing, overnight targets, the holiday tally) rather than re-deriving them, so those rules keep one definition in code.
- The agent sees people only by opaque id and only the data it needs to schedule. Names, away-time labels and away memos are never sent.
- Rule checks and the limits above are enforced by the server, so neither run instructions nor a preference note can talk the agent past them.
- A preference note reaches the agent only once screening passed it or an admin cleared its flag.

> The shift maximum was later removed (ADR 0012). In its place the agent version may not give anyone more than their required shifts.
