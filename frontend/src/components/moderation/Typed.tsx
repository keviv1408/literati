import { Fragment, type ReactNode } from 'react';

interface TypedProps { id?: string; children: string }

/** Text a player typed. It is never a link, and it cannot turn the words around it to the other direction. */
export function Typed({ id, children }: TypedProps) {
  return <bdi id={id} className="wrap-anywhere">{children}</bdi>;
}

/** Typed text that can hold line breaks. The border keeps it apart, so it cannot pass for words of this page. */
export function Quote(props: TypedProps) {
  return <blockquote className="my-1 border-s-2 border-sage ps-3 whitespace-pre-wrap"><Typed {...props} /></blockquote>;
}

/** Puts parts into a sentence of `texts.ts`, for example a typed name at `{name}`. */
export function fill(sentence: string, parts: Record<string, ReactNode>): ReactNode {
  return sentence.split(/\{(\w+)\}/).map((piece, index) => <Fragment key={index}>{index % 2 === 1 ? parts[piece] : piece}</Fragment>);
}
