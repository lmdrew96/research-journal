import type { JSX } from 'react';
import type { Excerpt } from '../../types';

/**
 * A highlight with the text around it, when known: the quote in the paper's
 * serif, the surrounding sentence quieter on either side, so it reads in context.
 */
export default function QuoteInContext({ excerpt }: { excerpt: Pick<Excerpt, 'quote' | 'contextBefore' | 'contextAfter'> }): JSX.Element {
  const { quote, contextBefore: before, contextAfter: after } = excerpt;
  return (
    <div className="excerpt-quote">
      {before && <span className="excerpt-context">…{before} </span>}
      {before || after ? <mark className="excerpt-highlight">{quote}</mark> : quote}
      {after && (
        <span className="excerpt-context">
          {/^[.,;:!?)\]]/.test(after) ? '' : ' '}
          {after}
          {/[.!?]["')\]]?$/.test(after) ? '' : '…'}
        </span>
      )}
    </div>
  );
}
