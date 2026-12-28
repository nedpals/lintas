/**
 * Extension keys written by this resolver. The OpenAjang spec asks third parties to use
 * a reverse domain they control and reserves the dotless `openajang` namespace for the
 * project, so keys here never use a bare source name such as `ics` or `bevy`.
 */
export const RESOLVER_EXTENSION_NAMESPACE = 'xyz.nedpals.lintas';

export const ICS_UID_EXTENSION = `${RESOLVER_EXTENSION_NAMESPACE}:ics-uid-v1`;
