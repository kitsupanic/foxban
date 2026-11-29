/**
 * The most common password roots, lowercase: the words that head the well-known public breach lists once their
 * trailing digits and symbols are taken off. `newPasswordProblem` refuses a password that is one of these, or one
 * of these followed by a short run of digits or symbols (`Password1!`, `Summer2024`). It ships to
 * the browser, so it stays under a thousand words: whole words only, never matched inside a longer password.
 */
const WORDS = [
  // Placeholders, keyboard walks and the like.
  `password passw0rd p@ssword p@ssw0rd pass passwd mypassword mypass newpassword passpass secret secrets letmein
  welcome welcom admin administrator root toor login logon master default changeme change guest user username test
  testing tester temp temporary demo sample nothing whatever anything something someone nobody private access
  opensesame trustno trustnoone abc abcd abcde abcdef qwe qwer qwert qwerty qwertz azerty qwertyu qwertyui
  qwertyuio qwertyuiop asdf asdfg asdfgh asdfghj asdfghjk asdfghjkl zxc zxcv zxcvb zxcvbn zxcvbnm qaz qazwsx
  qazwsxedc qweasd qweasdzxc qwaszx poiuytrewq lkjhgfdsa mnbvcxz 1qaz2wsx 1qaz2wsx3edc 1q2w3e4r 1q2w3e4r5t
  1q2w3e4r5t6y q1w2e3r4 q1w2e3r4t5 zaq12wsx zaq1xsw2 1qazxsw2 123qwe 123qweasd 123abc abc123 qwe123 a1b2c3d4
  11223344 12344321 123454321 147258369 159753 741852963 789456123 147852369 963852741 1234qwer qwer1234 iloveyou
  iloveu iloveyu loveyou ilovehim iloveher ilovemyself ihateyou imissyou teamo tequiero foxban kanban`,
  // Words of affection and everyday words.
  `love lovely loveme lover lovers loving baby babygirl babyboy babe babydoll angel angels angelface sweet sweetie
  sweety sweetheart sweetpea honey honeybee sugar cookie cookies cupcake chocolate candy banana apple orange cherry
  strawberry blueberry pumpkin pepper peanut butter peaches lemon mango coffee cheese pizza bacon chicken flower
  flowers rainbow sunshine sunny sunflower moonlight starlight stars star superstar shadow shadows darkness dream
  dreams dreamer magic miracle heaven hell devil freedom liberty justice peace happy happiness smile
  friends friend bestfriend family forever together always beautiful pretty princess prince queen king kingdom
  lady goddess hero legend champion winner number hello hellokitty hithere hiya goodbye goodluck lucky
  luckyme fortune money dollar dollars cash rich million success power powers energy boss bossman genius
  smart crazy silly funny cool coolness awesome amazing perfect special mystery`,
  // Nature, seasons and time.
  `spring summer autumn fall winter january february march april may june july august september october november
  december monday tuesday wednesday thursday friday saturday sunday weekend holiday christmas easter halloween
  birthday today tomorrow morning midnight ocean beach island river mountain forest garden nature earth planet
  galaxy universe thunder lightning storm snow snowball snowflake desert sunset sunrise`,
  // Animals.
  `monkey donkey dragon dragons tiger tigers tigger lion lions eagle eagles falcon hawk panther panthers jaguar
  leopard cheetah wolf wolves wolfpack bear bears teddy teddybear bunny rabbit kitten kitty kittycat pussycat cat
  cats dog dogs doggy doggie puppy puppies pony horse horses unicorn dolphin dolphins shark sharks whale turtle
  snake cobra viper scorpion spider butterfly bird birdie penguin parrot fish fishing cow pig piggy
  elephant giraffe zebra hamster mouse rat squirrel fox foxy coyote buffalo bulldog bulldogs boxer husky poodle
  goldfish ladybug bumblebee bee`,
  // Common first names and pet names.
  `michael michelle jessica ashley daniel danielle jennifer joshua matthew andrew andrea robert roberto thomas
  william james john johnny joseph david richard charles christopher chris christian christine christina anthony
  justin jason brandon kevin brian steven stephen eric patrick george edward peter paul mark jordan taylor hannah
  nicole amanda sarah samantha sam samuel jacob ethan alexander alex alexis alexandra emily emma olivia sophia
  isabella madison abigail elizabeth lauren megan rachel rebecca heather melissa amber crystal tiffany brittany
  stephanie kimberly victoria natalie natasha maria mariah marie anna annie sandra linda barbara susan karen nancy
  lisa laura mary patricia monica veronica vanessa diana diamond jasmine destiny charlie charlotte buster buddy
  bailey ginger maggie molly lucy daisy max maxwell rocky rocket oscar toby jack jackie jackson sammy shelby
  sophie chloe zoe lily bella coco simba nala lola sasha tucker cooper duke bandit harley smokey
  snoopy scooby garfield muffin pebbles oreo gizmo felix misty casper`,
  // Sport, teams and games.
  `football soccer baseball basketball hockey tennis golf golfer boxing wrestling skate skater surfer surfing
  runner racing nascar lakers yankees cowboys steelers patriots packers raiders broncos
  giants jets chiefs ravens redskins redsox celtics bulls warriors chelsea liverpool arsenal barcelona realmadrid
  madrid manutd manchester juventus milan inter bayern ajax celtic rangers tottenham everton newcastle leeds
  sporting benfica porto galatasaray fenerbahce flamengo corinthians boca player gamer gaming playstation
  xbox nintendo pokemon pikachu minecraft fortnite roblox zelda mario luigi sonic tetris pacman warcraft starcraft
  counter halo diablo`,
  // Films, books, music and heroes.
  `starwars jedi yoda skywalker vader darthvader matrix neo trinity morpheus terminator batman superman spiderman
  ironman wolverine hulk thor loki avengers marvel deadpool joker harleyquinn catwoman wonderwoman
  harrypotter hogwarts gandalf frodo hobbit legolas aragorn sauron narnia simpsons homer bart naruto sasuke
  goku dragonball onepiece bleach sailormoon totoro startrek spock enterprise metallica nirvana slipknot eminem
  beyonce rihanna shakira madonna elvis beatles rolling stones marley bobmarley tupac rockstar rocknroll guitar
  music musician singer dancer dancing rockyou`,
  // Cars, brands and tech.
  `ferrari porsche mercedes corvette camaro mustang harleydavidson yamaha honda toyota nissan subaru mazda bmw audi
  volvo jeep chevy chevrolet ford tesla lamborghini bugatti computer internet google facebook youtube
  twitter instagram linkedin myspace hotmail yahoo gmail microsoft windows iphone ipad samsung android nokia
  dell server database oracle cisco linux ubuntu system network security hacker hacking cyber robot
  robots wizard wizards`,
  // Faith, places and other perennials.
  `jesus jesuschrist christ god godisgood blessed blessing faith believe church amen hallelujah
  satan lucifer america usa canada mexico london paris berlin tokyo chicago dallas boston miami texas
  california florida brooklyn newyork australia england ireland scotland france germany italia brazil india
  pakistan nigeria philippines killer killers hunter hunters sniper soldier warrior ninja samurai pirate
  pirates cowboy cowgirl biker rebel outlaw gangster gangsta thug badboy badgirl goodgirl bigboy bigdaddy
  daddy mommy mama papa mother father brother sister children student teacher school college university
  office business company manager doctor nurse police fireman army navy marine marines`,
  // Other languages' words for password and love.
  `contrasena clave motdepasse passwort kennwort wachtwoord senha parola salasana haslo heslo lozinka jelszo sifre
  amor amore amour chouchou bonjour soleil schatz hallo liebe ciao`,
  // Profanity that tops every list.
  `fuckyou fuckoff fuckme fucker shit bitch asshole bastard sucker suckit`,
]
  .join(" ")
  .split(/\s+/)
  .filter((word) => word !== "");

export const COMMON_PASSWORDS: ReadonlySet<string> = new Set(WORDS);
