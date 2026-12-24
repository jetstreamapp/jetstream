import { ExpressionConditionType, ExpressionType, SalesforceOrgUi } from '@jetstream/types';
import { act, render, waitFor } from '@testing-library/react';
import { ComponentProps } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { ExpressionContainer } from '../ExpressionContainer';

// Capture the drop handler, jsdom does not have the layout information required to simulate a drag
const dragDrop = vi.hoisted(() => ({ onDragEnd: undefined as undefined | ((event: unknown) => void) }));

vi.mock('@dnd-kit/react', async (importOriginal) => {
  const original = await importOriginal<typeof import('@dnd-kit/react')>();
  return {
    ...original,
    DragDropProvider: (props: ComponentProps<typeof original.DragDropProvider>) => {
      dragDrop.onDragEnd = props.onDragEnd as typeof dragDrop.onDragEnd;
      return <original.DragDropProvider {...props} />;
    },
  };
});

function createRow(key: number, value: string): ExpressionConditionType {
  return {
    key,
    resourceType: 'TEXT',
    selected: { resource: 'Name', resourceGroup: null, function: null, operator: 'eq', value },
  };
}

describe('ExpressionContainer moving rows', () => {
  // restored queries number their keys from 0, so a leading group has a key of 0
  const EXPRESSION: ExpressionType = {
    action: 'AND',
    rows: [
      { key: 0, action: 'OR', rows: [createRow(1, 'A'), createRow(2, 'B')] },
      { key: 3, action: 'OR', rows: [createRow(4, 'C'), createRow(5, 'D')] },
      createRow(6, 'E'),
    ],
  };

  it.each([
    [
      'from the root into the group',
      { rowKey: 6 },
      { type: 'group', groupKey: 0 },
      [
        [0, [1, 2, 6]],
        [3, [4, 5]],
      ],
    ],
    ['from the group to the root', { rowKey: 1, groupKey: 0 }, { type: 'root' }, [1, [0, [2]], [3, [4, 5]], 6]],
    ['from the group into another group', { rowKey: 1, groupKey: 0 }, { type: 'group', groupKey: 3 }, [[0, [2]], [3, [4, 5, 1]], 6]],
  ])('moves a row %s when the group key is 0', async (_, source, target, expected) => {
    const onChange = vi.fn();
    render(
      <ExpressionContainer
        org={{} as SalesforceOrgUi}
        actionLabel="Filter When"
        resources={[]}
        operators={[]}
        expressionInitValue={EXPRESSION}
        onChange={onChange}
      />,
    );

    act(() => dragDrop.onDragEnd?.({ operation: { source: { data: source }, target: { data: target } }, canceled: false }));

    await waitFor(() => {
      const { rows }: ExpressionType = onChange.mock.lastCall?.[0] ?? { rows: [] };
      expect(rows.map((row) => ('rows' in row ? [row.key, row.rows.map(({ key }) => key)] : row.key))).toEqual(expected);
    });
  });
});
