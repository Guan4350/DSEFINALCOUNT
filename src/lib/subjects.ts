import type { Subject, SubjectCategory } from '../types';
import { DEFAULT_SUBJECTS } from './defaults';

/** The built-in placeholder that names the elective category, not a real subject. */
export const ELECTIVE_PLACEHOLDER_ID = 'sub-elective';

const SUBJECT_CATEGORIES: SubjectCategory[] = ['CHI', 'ENG', 'MATH', 'CSD', 'ELECTIVE'];

export function isElectivePlaceholder(subject: Subject): boolean {
  return (
    subject.category === 'ELECTIVE' &&
    (subject.id === ELECTIVE_PLACEHOLDER_ID || (!subject.custom && subject.name === '選修科'))
  );
}

export function customSubjectsOf(subjects: Subject[]): Subject[] {
  return subjects.filter((subject) => subject.custom).map((subject) => ({ ...subject }));
}

/**
 * Build the one canonical subject list used by every device:
 * built-in core subjects first, then the custom subjects saved in settings.
 * Duplicate ids/names are ignored so a stale device cannot create copies.
 */
export function mergeSubjectsWithDefaults(customSubjects: Subject[]): Subject[] {
  const result = DEFAULT_SUBJECTS.map((subject) => ({ ...subject }));
  const ids = new Set(result.map((subject) => subject.id));
  const names = new Set(result.map((subject) => subject.name.trim().toLowerCase()));

  for (const subject of customSubjects) {
    if (!subject || typeof subject.id !== 'string' || typeof subject.name !== 'string') continue;
    const id = subject.id.trim().slice(0, 100);
    const name = subject.name.trim().slice(0, 32);
    if (!id || !name || ids.has(id) || names.has(name.toLowerCase())) continue;
    const category = SUBJECT_CATEGORIES.includes(subject.category) ? subject.category : 'ELECTIVE';
    result.push({ id, name, category, custom: true });
    ids.add(id);
    names.add(name.toLowerCase());
  }
  return result;
}

export interface SubjectGroups {
  core: Subject[];
  electives: Subject[];
}

/**
 * Core subjects stay in their existing flat order. "選修科" is only a group
 * label for custom electives; pass includePlaceholder when an old record still
 * references the built-in placeholder id.
 */
export function subjectGroups(subjects: Subject[], includePlaceholder = false): SubjectGroups {
  return {
    core: subjects.filter((subject) => subject.category !== 'ELECTIVE'),
    electives: subjects.filter(
      (subject) =>
        subject.category === 'ELECTIVE' &&
        (includePlaceholder || !isElectivePlaceholder(subject)),
    ),
  };
}
