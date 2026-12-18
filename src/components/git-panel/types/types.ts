import type { Project, ProjectSession } from '../../../types/app';

export type GitPanelView = 'changes' | 'history' | 'branches' | 'turns';
export type FileStatusCode = 'M' | 'A' | 'D' | 'U';
export type GitStatusFileGroup = 'modified' | 'added' | 'deleted' | 'untracked';
export type ConfirmActionType = 'discard' | 'delete' | 'commit' | 'pull' | 'push' | 'publish' | 'revertLocalCommit' | 'deleteBranch';

export type FileDiffInfo = {
  old_string: string;
  new_string: string;
};

export type FileOpenHandler = (filePath: string, diffInfo?: FileDiffInfo) => void;

export type GitPanelProps = {
  selectedProject: Project | null;
  selectedSession?: ProjectSession | null;
  isMobile?: boolean;
  onFileOpen?: FileOpenHandler;
  /** T-2095: conversation whose turn checkpoints the "Turn changes" tab reads. */
  turnSessionId?: string | null;
  /** T-2095: a chip's request to open the "Turn changes" tab on one turn. */
  turnFocus?: { sessionId: string; turnSeq: number; nonce: number } | null;
};

export type GitStatusResponse = {
  branch?: string;
  hasCommits?: boolean;
  modified?: string[];
  added?: string[];
  deleted?: string[];
  untracked?: string[];
  error?: string;
  details?: string;
};

export type GitRemoteStatus = {
  hasRemote?: boolean;
  hasUpstream?: boolean;
  branch?: string;
  remoteBranch?: string;
  remoteName?: string | null;
  ahead?: number;
  behind?: number;
  isUpToDate?: boolean;
  message?: string;
  error?: string;
};

export type GitCommitSummary = {
  hash: string;
  author: string;
  email?: string;
  date: string;
  message: string;
  stats?: string;
};

export type GitDiffMap = Record<string, string>;

export type GitStatusGroupEntry = {
  key: GitStatusFileGroup;
  status: FileStatusCode;
};

export type ConfirmationRequest = {
  type: ConfirmActionType;
  message: string;
  /** A delete of a whole untracked folder, titled as a folder rather than a file (B-2030). */
  folder?: boolean;
  onConfirm: () => Promise<void> | void;
};

export type UseGitPanelControllerOptions = {
  selectedProject: Project | null;
  selectedSession?: ProjectSession | null;
  activeView: GitPanelView;
  onFileOpen?: FileOpenHandler;
};

export type GitPanelController = {
  gitStatus: GitStatusResponse | null;
  gitDiff: GitDiffMap;
  isLoading: boolean;
  currentBranch: string;
  branches: string[];
  localBranches: string[];
  remoteBranches: string[];
  recentCommits: GitCommitSummary[];
  commitDiffs: GitDiffMap;
  remoteStatus: GitRemoteStatus | null;
  isCreatingBranch: boolean;
  isFetching: boolean;
  isPulling: boolean;
  isPushing: boolean;
  isPublishing: boolean;
  isCreatingInitialCommit: boolean;
  operationError: string | null;
  clearOperationError: () => void;
  refreshAll: () => void;
  switchBranch: (branchName: string) => Promise<boolean>;
  createBranch: (branchName: string) => Promise<boolean>;
  deleteBranch: (branchName: string) => Promise<boolean>;
  handleFetch: () => Promise<void>;
  handlePull: () => Promise<void>;
  handlePush: () => Promise<void>;
  handlePublish: () => Promise<void>;
  discardChanges: (filePath: string) => Promise<void>;
  deleteUntrackedFile: (filePath: string) => Promise<void>;
  fetchCommitDiff: (commitHash: string) => Promise<void>;
  generateCommitMessage: (files: string[]) => Promise<string | null>;
  commitChanges: (message: string, files: string[]) => Promise<boolean>;
  createInitialCommit: () => Promise<boolean>;
  openFile: (filePath: string) => Promise<void>;
};

export type GitApiErrorResponse = {
  error?: string;
  details?: string;
};

export type GitDiffResponse = GitApiErrorResponse & {
  diff?: string;
};

export type GitBranchesResponse = GitApiErrorResponse & {
  branches?: string[];
  localBranches?: string[];
  remoteBranches?: string[];
};

export type GitCommitsResponse = GitApiErrorResponse & {
  commits?: GitCommitSummary[];
};

export type GitOperationResponse = GitApiErrorResponse & {
  success?: boolean;
  /** Machine-readable refusal reason, e.g. UNTRACKED_FOLDER_HAS_IGNORED_FILES (B-2030). */
  code?: string;
  output?: string;
};

export type GitGenerateMessageResponse = GitApiErrorResponse & {
  message?: string;
};

export type GitFileWithDiffResponse = GitApiErrorResponse & {
  oldContent?: string;
  currentContent?: string;
  isDeleted?: boolean;
  isUntracked?: boolean;
};
