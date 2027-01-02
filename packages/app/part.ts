// Pure composition. A Part is one piece of state and its rules, usable inside an
// app's root, inside another Part, or alone in a window (`createLocal`). It knows
// nothing about the kernel, the DOM, or where its effects run.

// What one update produces. `state` is always present, so an array state is never
// mistaken for a pair. `effect` is work for whoever runs the part; `output` is a
// message for the immediate owner. `undefined` means there is none.
export interface PartStep<State, Effect = never, Output = never> {
	readonly state: State
	readonly effect?: Effect
	readonly output?: Output
}

// `update` is synchronous and pure, and may run more than once for one message.
// Return the same `state` reference when nothing changed.
export interface Part<State, Message, Effect = never, Output = never> {
	readonly init: State
	update(state: State, message: Message): PartStep<State, Effect, Output>
}

// A child's effect and output must each be mapped exactly when it declares one, so
// neither is dropped unnoticed. `object` only rules out undefined; `lift` types the
// callbacks themselves.
type Handled<Effect, Output> = ([Effect] extends [never]
	? { effect?: undefined }
	: { effect: object }) &
	([Output] extends [never] ? { output?: undefined } : { output: object })

// Lift a child's step into its parent. The child's next state is installed first;
// `output` then receives that parent step, with any lifted effect still on it, and
// returns the finished one.
export function lift<
	Child,
	ChildEffect,
	ChildOutput,
	State,
	Lifted = never,
	Effect = never,
	Output = never
>(
	child: PartStep<Child, ChildEffect, ChildOutput>,
	maps: {
		state: (child: Child) => State
		effect?: (effect: ChildEffect) => Lifted
		output?: (step: PartStep<State, Lifted>, output: ChildOutput) => PartStep<State, Effect, Output>
	} & Handled<ChildEffect, ChildOutput>
): PartStep<State, Lifted | Effect, Output> {
	const step = {
		state: maps.state(child.state),
		effect: child.effect === undefined ? undefined : maps.effect?.(child.effect)
	}
	return child.output === undefined || !maps.output ? step : maps.output(step, child.output)
}

// Return a step from a `t.on`, `t.commit`, or other app edge. The pair is explicit
// even without an effect, which keeps array states intact. A root has no owner, so
// a step that can carry an output does not type-check here.
// The first overload keeps an edge's expected array state from being read as the
// type of an effect the step does not have.
export function toEdge<State>(step: PartStep<State>): [State, undefined]
export function toEdge<State, Effect>(step: PartStep<State, Effect>): [State, Effect | undefined]
export function toEdge<State, Effect>(step: PartStep<State, Effect>): [State, Effect | undefined] {
	return [step.state, step.effect]
}
