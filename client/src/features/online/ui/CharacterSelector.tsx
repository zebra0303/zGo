import { useTranslation } from "react-i18next";
import { CHARACTERS, CharacterType } from "@/entities/online/model/types";

interface CharacterSelectorProps {
  selected: CharacterType | null;
  onSelect: (character: CharacterType) => void;
  disabledCharacter?: CharacterType | null;
}

const CharacterSelector = ({
  selected,
  onSelect,
  disabledCharacter,
}: CharacterSelectorProps) => {
  const { t } = useTranslation();

  return (
    <div
      role="radiogroup"
      aria-label={t("online.character", { defaultValue: "Character" })}
      className="grid grid-cols-3 gap-2"
    >
      {CHARACTERS.map((char) => {
        const isDisabled = char.id === disabledCharacter;
        const isSelected = selected === char.id;
        return (
          <button
            key={char.id}
            type="button"
            role="radio"
            aria-checked={isSelected}
            onClick={() => !isDisabled && onSelect(char.id)}
            disabled={isDisabled}
            className={`flex flex-col items-center gap-1 p-3 rounded-xl border-2 transition-all ${
              isDisabled
                ? "border-gray-100 dark:border-gray-700 bg-gray-100 dark:bg-gray-800 opacity-40 cursor-not-allowed"
                : isSelected
                  ? "border-[var(--primary)] bg-[var(--primary)]/10 shadow-sm scale-105"
                  : "border-gray-200 dark:border-gray-600 hover:border-gray-300 dark:hover:border-gray-500"
            }`}
          >
            <span className="text-3xl" aria-hidden="true">
              {char.emoji}
            </span>
            <span className="text-[10px] font-bold text-gray-500 dark:text-gray-400">
              {char.label}
            </span>
          </button>
        );
      })}
    </div>
  );
};

export default CharacterSelector;
