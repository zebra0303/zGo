import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import { useGameStore, getPathToNode } from "@/entities/match/model/store";
import { HistoryNode } from "@/entities/match/model/types";

/**
 * Shared hook: builds the full main-branch path (ancestor + continuation)
 * from the current node. Used by ReviewPanelWidget.
 */
export const useGamePath = () => {
  // Scope store subscription with useShallow to avoid re-renders on unrelated store updates
  const { currentNode, gameTree } = useGameStore(
    useShallow((s) => ({
      currentNode: s.currentNode,
      gameTree: s.gameTree,
    })),
  );

  return useMemo(() => {
    const ancestorPath = getPathToNode(gameTree, currentNode.id) || [
      currentNode,
    ];

    // Walk down the main branch from currentNode
    const continuationPath: HistoryNode[] = [];
    let curr: HistoryNode | undefined = currentNode.children[0];
    while (curr) {
      continuationPath.push(curr);
      curr = curr.children[0];
    }

    const fullPath = [...ancestorPath, ...continuationPath];
    const currentIndexInPath = ancestorPath.length - 1;
    const totalMoves = Math.max(1, fullPath.length - 1);

    return { fullPath, currentIndexInPath, totalMoves };
  }, [gameTree, currentNode]);
};
