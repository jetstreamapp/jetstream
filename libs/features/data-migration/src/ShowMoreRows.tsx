/** How many rows a list loads at a time */
export const ROWS_PER_LOAD = 5000;

interface ShowMoreRowsProps {
  shown: number;
  total: number;
  onShowMore: () => void;
}

/** Says when a list does not hold everything, and loads more of it */
export const ShowMoreRows = ({ shown, total, onShowMore }: ShowMoreRowsProps) => {
  if (shown >= total) {
    return null;
  }
  return (
    <p className="slds-m-vertical_xx-small">
      Showing {shown.toLocaleString()} of {total.toLocaleString()}.{' '}
      <button className="slds-button" onClick={onShowMore}>
        Show {Math.min(ROWS_PER_LOAD, total - shown).toLocaleString()} more
      </button>
    </p>
  );
};
