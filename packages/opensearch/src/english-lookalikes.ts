/**
 * Everyday English words that are also a spelling of a Greek, Hebrew or Aramaic
 * one: "time" is τιμή, and "love" sounds like לֵב. A search for one means the
 * English word. They're the words of 4 letters or more among the 30,000 most
 * common in English (the `wordfreq` package) for which `originalQueryTerms` gives
 * a key of a word in the Bible, without those that people do type for the
 * original, such as "logos", "shalom" and "psyche".
 */
export const ENGLISH_LOOKALIKES: ReadonlySet<string> = new Set(
  `
  aaron aback abbas abbot abbott abdel abel abigail abraham accra accuse
  acer adam aden admin afar agar agatha akbar akin akira akron alam alameda
  alas alba alfa alia allen alloys alma aloe alone alot alta alvin amin amir
  amish amit amman amor amos analyse analysis andhra andrea andreas andres
  ange angelo anita anna annie anthrax anti anya apes apollo arab arabia
  arabian arches ares argo argos argus aria arid ariel ariz armageddon aroma
  aron array arrow artemis arty arya asap asbestos asher asia asian assam
  astra athena attach attack attacker attic auto automate autos avery aviv
  avon baba babe baby babylon backer bacon bader bagged bahamas bail bain
  bait bake baker baku bale bali ballad balloon ballot ballots bama bane
  barack barca bare barely barley baron barre barred barrel barrie barron
  barry basal base bashir basis bassett bathe bathed batted batter battered
  bazaar beacon bead beale beam bear beaten beater beatty becker beckham
  beer beet began beggar begged behave behaved bein beirut beit belle benin
  benoit beset bethesda bethlehem better beware bhai bharat bias bien bihar
  billy bitten black blake blame blamed bleep blew blog bloke blot boats
  boca bode body boer bogged bona bone bono bony booker boomer boon boone
  boos booty booze bora bore bose bother bots bowed bower boyle brad brat
  brave breach break bred breed brew brice brick brim brit britt brock broke
  brom brooch brook brooke broom broth brow bruce bryce bucky bunny bury
  byron cabal cabin cable cabo cabot cache cadre cafe cafes caffeine caged
  cahill cain caine cairo cake caleb cali called callous came camel camera
  canaan canal candace cane canes canned cannes cannon cannot canon cape
  capes cara carat carcass care cared career cares carey cargo carmel carney
  caro carrie carrot carrots carry carve cary casa case casey casket caster
  catastrophe cate cater cathy cato cave caved cease ceased cecilia cedar
  celeb celia cena centurion ceylon chad chai chain chair chanel channel
  character charity charred chase chased chaser chat chatham chatter chavez
  cheaper cheater chechnya cheddar chen chet chevron chewed cheyenne chicken
  chico chili chilli chilly chime chimes chin china chino chloe choke choose
  chopper chore chores chorus chose chosen christy chum cinnamon cipher citi
  city claim clam claude claudia clause claw clay clem clit clot cloth club
  coach coca cocky coco cocoon coffees cohen coil coke cola cole coles coli
  colleen colo colon coma come comes comet comets comey comma cone cones
  coney cooke cooker cooled cooper cope copper copy cora core cores corey
  cory cosmo cosy cote cousin cove cover cowell cozy crab crack crafty cram
  crayon creep crete crew crisis criteria criterion cross crypto cuba cuckoo
  currie curry custodian cycle czar czech daca dada dade dakar dame dana
  dani daniel danny dara darcy dare dash data date dave davey david deborah
  decal decker deli demo demon derek deus diagnosis diaspora dice dina dinah
  diva diver docker dolly dome dora dory dose dove dover doyle duel dulles
  duly dune dunne dunno dylan dynamo echo econ eden edna either elias ellen
  elon emanuel emmett emory enoch ephraim eras erin erode essay ester esther
  ethan ether eton eureka euro even ever evil exes eyeball eyre ezra face
  fake fame farah fare fares faso fatal fate fatty feat felix felony femme
  ferret file filly fishy flag flak fleet flocks folly footer footy fore
  foresee foster frat fred freed frees fresh fret funny gabby gabe gabriel
  gala gale galley gallo gave gaza gear gene genes geneva gina ginny given
  gloom gnome goal goes goliath gram grim grimm guru habit hacker haha hahah
  hail hair haiti haitian hale haley halle halo hamas hammer hana hanna
  hannah hannity happy hara haram harass hardy hare harem hari harmon harrow
  harry harvey hasan haskell hassan hate hater haute haven havin hawley haze
  hazel hazy healed healthy healy hearty heater heather heaven heavy hebron
  hector heineken heir heiress helen herein heres herman hermann hermes
  heywood hickey hide hides hike hilly hitter hives hobbes hockey hola hole
  holed holes holly holy home homer homes hone honey hooker hooper hooray
  hoover hopes hopper horde horrid horse hose hotel hotter houses hove hover
  howe howell hugged hula hurry hyde hypocrites hyun iain icon idea imam
  innate iraq iris irish iron isaac isla israel israelites italia italian
  ithaca kabir kabul kale kali kamal kamala kami kane kano kapoor kara karan
  kareem karen kari karim karin kate kathy kato katy katz kaye keane kearney
  keaton kenneth kenya keto kevin khaki khaled khalifa khalil khmer kicked
  kicker kiddo kiki kilo kinase kira kitty kiwi klein koala kobe koch kodak
  koran korea kush kyoto labor lace lacey lacy laden lady lager lair lake
  lakh lala lama lame lana lapse lara lard larva laser lava leach lead leafy
  leah leaky lease leased lebanon legion lego leila lennon lenny leon lesser
  lester level lever levi liam liar libby libya lila lima limbo lime limo
  lion lips lira live liver lobe locke locked lockheed loco logo lois lola
  looked loose lose love loved lowe luca lucas lucia luka lukas lush lydia
  lyme lyon mabel mace macedonia macedonian mach macho mackay macon macy
  madam made maggie mahal maher main maine make maker malay male mallet
  malta mammal mammoth mana mane mani maniac manny manor manu many mara
  marcos mare mari maria mariah marian marred marry martha mary mash massa
  masse massey master mata mate matte matthias mayan maze mccabe mckenna
  meade meal meant meat medina meet mega megan meghan mein melee mellon melo
  melon member memory mena mere mesh messes messy meter meth methyl metro
  metropolis mets mica micah michael michele michelle micro mika mila mile
  miley milky millet million milo mime mimi mina mine mines mini miriam
  mocked modi mona money mono moody mooney moore mora moray more mori moron
  moto motto mouse mover mower muse muses mush mute myra nacho nada nadu
  nagar names nana napa nasa nassau nasty natal nathan naval nave navy
  nazareth neither neon nepal nerd nero netanyahu nets newbie newell neymar
  nice niche nico niger niggas nike niko nikon nissan nite noah nobel nodded
  node noose nora nose noses note noun nova novak novel nyse obeyed odin
  offer ofthe omar omen ones open oprah orion ouch oval oven over owed owen
  pace pale palin pallet pane paragon parrot parrots party pasha paso passes
  patriarchy patti patty paulo pause peace peat peer pellet peoria perez
  peri peru peta peter petra pharaoh philadelphia philippe philly phone
  phones phony photon photos pier pine pinot pisa piston pita pity places
  plane planes plasma playa poked pole poles polish pollen polly polo poly
  pony poole pore pores potter potty pratt prays pres press priscilla
  prognosis pros proto proton psycho push puts python qaeda qatar rabbit
  rabid raccoon rachel rafa rama rana rani rape rash rats rave ravi rayon
  reagan rebecca rebekah reboot recess regal region rehab reuben rhode rhyme
  rico ripe rizzo robe rochelle rode roma rome ronny rope rowe ruben rush
  sacked safer saga sagan sahara salad salah sale saleh salem salle sally
  salmon salon saloon sama same sampson samuel sana sane sapphire sara sarah
  sata saul save scar scary scene scenes schema schiff scorpion scotia
  scotus scully seaman season seater sega sephora sergio sesame session seth
  setter sever sewer shabby shah shake shaken shaker shalt sham shaman
  shamed shan shaq share sharia sharks sharon shave shear shed sheer shen
  sher shine shit shitty shiva shiver shocked shocker shone shooter shot
  shove shovel shower shut silas simon sinai sion sire sissy situ skim skip
  slab slack sled sleek sleep smack smell sober soccer sofa sofia soho
  solomon soothe sora soros sorry sous spar spare spat spec speck speech
  spell spock spot star starr stash stasis steer stefano stereo stole stolen
  stow strenuous success sugar sure surrey susanna swam swat sweeney swell
  sykes symphony syndrome syria syrian taboo tacky tacos take taker takin
  tale tame tanaka tania tanya tape taper tapes tara tariq taser tata tate
  taurus taxis teacher tear tease teaser techno tele terre thea thee themes
  theorem therein thom thomas thor threw thyme tidal tiki tile time times
  tina tire tito titty tofu token tome tone tonne tore toro tote tout towed
  track trauma tris trish trope tropes tsar tummy tune tutu twat tweet
  tweets tycoon typos tyranny tyre uber upper uranus user uses vacuum vader
  vail vain vale valley vane vanity vape vary vase veal veer vega vegan vein
  veneer venice vera veto vettel vial vibe vicar vicki vicky viet villa
  vinny vita vito vitro viva vivo vlad vocal vodka vote voter vowed wacky
  waco wade wafer waged wager wagon wait waits wake walcott wallets wallis
  wally wanna ware wary washer water watered watson wave waved wavy weaken
  weaker wealthy weary weather weathered weave webcam webster weiner whack
  whale what whats wheel when wherein whether whim whine whit white whoa
  whole wholly whore whos whose whyte wickham wide wife wiki willy wipe wire
  wisdom witty woke woken wooded woody wore worry wrath wreck writ yadav
  yahoo yale yard yelled zara zero zeus zion zone zuma
`
    .trim()
    .split(/\s+/),
);
