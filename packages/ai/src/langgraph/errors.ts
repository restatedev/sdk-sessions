// LangGraph errors that a retry would meet again, as terminal errors. The list
// matches the Python SDK's restate/agents/langgraph/_errors.py.
import * as restate from '@restatedev/sessions';
import { EmptyInputError, GraphRecursionError, InvalidUpdateError } from '@langchain/langgraph';

/**
 * The terminal error for a graph run that failed with `error`, if a retry
 * cannot help: an error LangGraph's runtime throws itself, not one of a node,
 * a tool or a model.
 *
 * - `GraphRecursionError`: the run exceeded its `recursionLimit` (a model that
 *   keeps calling tools, say). Each retry would run on with a fresh limit and
 *   call the model again.
 * - `InvalidUpdateError`: a step's update does not fit the state (two nodes
 *   writing a single-value field in one step, say). A retry makes the same
 *   update.
 * - `EmptyInputError`: the run had no input.
 */
export function terminalOf(error: unknown): restate.TerminalError | undefined {
  let why: string;
  if (error instanceof GraphRecursionError) why = 'the graph stopped at its recursion limit';
  else if (error instanceof InvalidUpdateError) why = 'the graph made an invalid state update';
  else if (error instanceof EmptyInputError) why = 'the graph got no input';
  else return undefined;
  return new restate.TerminalError(`${why}: ${error.message}`);
}
