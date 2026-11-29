import { t } from '@/lib/i18n';

export interface Chapter {
  title: string;
  copy: string;
  caption: string;
  labels: [text: string, x: number, y: number][];
}

export function getChapters(): Chapter[] {
  return [
    {
      title: t('guide.takeASeat'),
      copy: t('guide.inThisClassicSixPlayerHandTwo'),
      caption: t('guide.threeSeatsOnEachSide'),
      labels: [[t('guide.you'), 50, 89], [t('guide.maya'), 20, 79], [t('guide.raj'), 20, 44], [t('guide.lin'), 50, 34], [t('guide.ana'), 80, 44], [t('guide.omar'), 80, 79]],
    },
    {
      title: t('guide.thinkInSixes'),
      copy: t('guide.takeTheSevensOutEachSuitNow'),
      caption: t('guide.lowDiamondsAThrough6'),
      labels: [],
    },
    {
      title: t('guide.readYourHand'),
      copy: t('guide.youLookDownAndFindTheAce'),
      caption: t('guide.yourLowDiamonds'),
      labels: [[t('guide.you'), 50, 81]],
    },
    {
      title: t('guide.askForOneCard'),
      copy: t('guide.mayaDoYouHaveTheSixOf'),
      caption: t('guide.yourRequest6'),
      labels: [[t('guide.you'), 28, 82], [t('guide.maya'), 76, 73]],
    },
    {
      title: t('guide.aYesKeepsTheTurn'),
      copy: t('guide.mayaHasTheSixSheHandsIt'),
      caption: t('guide.mayaGivesYouTheSix'),
      labels: [[t('guide.you'), 50, 82]],
    },
    {
      title: t('guide.aNoPassesIt'),
      copy: t('guide.thisTimeYouAskLinForThe'),
      caption: t('guide.theTurnPassesToLin'),
      labels: [[t('guide.you'), 31, 80], [t('guide.linNextTurn'), 77, 73]],
    },
    {
      title: t('guide.listenBetweenTurns'),
      copy: t('guide.aFewTurnsLaterAnaAsksMaya'),
      caption: t('guide.anaSQuestionGivesYouAClue'),
      labels: [[t('guide.yourThree'), 24, 75], [t('guide.anaSHiddenCards'), 73, 75]],
    },
    {
      title: t('guide.trackTheMissingTwo'),
      copy: t('guide.overTheNextFewTurnsYouSee'),
      caption: t('guide.youHoldFourAnaHoldsTwo'),
      labels: [[t('guide.you'), 29, 76], [t('guide.ana'), 76, 76]],
    },
    {
      title: t('guide.callTheSet'),
      copy: t('guide.onYourTurnDeclareLowDiamondsName'),
      caption: t('guide.yourDeclarationAllSixAccountedFor'),
      labels: [[t('guide.youA356'), 50, 45], [t('guide.ana24'), 50, 91]],
    },
    {
      title: t('guide.bankThePoint'),
      copy: t('guide.everyOwnerMatchesYourTeamScoresOne'),
      caption: t('guide.lowDiamondsWonByYourTeam'),
      labels: [[t('guide.yourTeam1'), 50, 83]],
    },
  ];
}
